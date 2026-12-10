/**
 * Twilio ConversationRelay for Ava (RELAY=on, staging trial, Nov 2026).
 *
 * Twilio does the audio side: Deepgram Flux listens and decides when the
 * caller is done, ElevenLabs speaks (the voice in RELAY_VOICE), Twilio handles
 * interruptions and ignores "mm-hm" backchannels. Our WebSocket at /relay
 * receives each finished caller turn as text and sends Ava's reply as text.
 * Everything that made today's quirks (the audio pump, the prompt cache, the
 * TTS socket, barge-in grace, turn hold) is not involved.
 *
 * What runs here is the same script and state machine as the pipeline, with
 * the same free-form replies from the LLM. Calls are saved to Neon with their
 * transcript (no audio recording: Twilio keeps the audio).
 *
 *   TwiML:     relayTwiml({ host, callerNumber })          from POST /twilio/voice
 *   WebSocket: new RelaySession(ws, { llm })                 for wss://host/relay
 *   Hand-off:  relayEndedTwiml({ handoffData, callerNumber, transferNumber })  from the <Connect action>
 */

const { WebSocket } = require('ws');
const { createCallStateMachine } = require('./state/call-state-machine');
const { SYSTEM_PROMPT, GREETING, STATES, CLOSE, SAFETY, OUT_OF_SCOPE } = require('./scripts/rse-script');
const { classifyIntent, detectRealPersonRequest } = require('./utils/intent-classifier');
const { cleanCallData } = require('./utils/data-cleanup');
const { logCallIntake } = require('./utils/google-sheets-logger');
const { saveCall: saveCallToDb, createTranscriptRecorder, skipsOfficeSideEffects } = require('./utils/call-db');
const { normalizeSpokenNumbers } = require('./pipeline/numbers');
const { shapeForSpeech } = require('./pipeline/speech-shaping');
const { startCallRecording, ingestCallRecordingsByPolling } = require('./utils/twilio-recording');
const { isSmokeCaller } = require('./monitor/smoke-call');
const { createRelayBrain } = require('./relay-brain');

// Who reads the caller's turns: "llm" (src/relay-brain.js: a short model call
// per turn, the script still decides what is asked) or "rules" (the old
// pattern-matching state machine, kept as the way back: RELAY_BRAIN=rules).
const RELAY_BRAIN = (process.env.RELAY_BRAIN || 'llm').toLowerCase();
// A throwaway model read at call start, during the greeting, so the brain's
// instructions are already cached when the caller's first words arrive.
const RELAY_BRAIN_WARM = (process.env.RELAY_BRAIN_WARM || 'on').toLowerCase() !== 'off';
// The caller says nothing after Ava finishes: nudge after this long, again
// after the same wait, and hang up on the third silence. ConversationRelay
// sends nothing while the line is quiet, so the timer is ours.
const RELAY_SILENCE_MS = Number(process.env.RELAY_SILENCE_MS ?? 9000);
// How long after a caller turn "Okay." is sent when the turn needs the model (-1 turns it off).
// Off since Nov 18 2026: on a real call the "Okay." before every answer sounded out of place.
const RELAY_EARLY_ACK_MS = Number(process.env.RELAY_EARLY_ACK_MS ?? -1);
// Ava was cut off and no caller words followed (her own voice echoing back, a small noise): she says the line again after this long.
// Twilio's own echo filter is off: with it on a real test call
// lost whole caller answers (Nov 18 2026: "No email, just call me" arrived as "me."). Unfinished prompts are on: they tell us the caller is still talking (a long spelling no longer gets "Are you still there?").
const RELAY_ECHO_FILTER = (process.env.RELAY_ECHO_FILTER || '').toLowerCase() === 'on' ? 'true' : 'false';
const RELAY_PARTIAL_PROMPTS = (process.env.RELAY_PARTIAL_PROMPTS || 'on').toLowerCase() === 'on' ? 'true' : 'false';
// Without unfinished prompts there is no sign the caller is still talking, so the wait is longer.
const RELAY_RESAY_MS = Number(process.env.RELAY_RESAY_MS ?? (RELAY_PARTIAL_PROMPTS === 'true' ? 2500 : 4500));
// Roughly how long the voice takes to say a line (measured on v4 turbo, Nov 2026; the default voice is now turbo v2.5).
const SPEECH_MS_PER_CHAR = Number(process.env.RELAY_SPEECH_MS_PER_CHAR ?? 75);
const estimateSpeakMs = (text) => (SPEECH_MS_PER_CHAR ? 500 + String(text || '').length * SPEECH_MS_PER_CHAR : 0);

// ElevenLabs voice string for Twilio: VOICE_ID-MODEL-SPEED_STABILITY_SIMILARITY
// (v3/v4 models take STABILITY_SIMILARITY only). Default: Eryn hyper-real on
// turbo v2.5 with the settings staging uses, so the first call compares like
// for like; RELAY_VOICE=kdnRe2koJdOK4Ovxn2DI-v4_turbo-0.65_0.75 tries v4.
const RELAY_VOICE = process.env.RELAY_VOICE || 'kdnRe2koJdOK4Ovxn2DI-turbo_v2_5-0.92_0.65_0.75';
// Flux's own end-of-turn confidence (0.5 eager .. 0.9 patient). 0.7 cut
// "What's the" and "171 Main Street," off mid-sentence on the first relay
// call; Twilio's default 0.8 is kept.
const RELAY_EOT_THRESHOLD = process.env.RELAY_EOT_THRESHOLD || '0.8';
// After a finished caller turn, wait this long for the next one and merge
// them ("171 Main Street," + "Madison, New Jersey." were answered apart).
// Same idea as the pipeline's TURN_HOLD_MS.
const RELAY_TURN_HOLD_MS = Number(process.env.RELAY_TURN_HOLD_MS ?? 700);
const RELAY_SPELL_HOLD_MS = Number(process.env.RELAY_SPELL_HOLD_MS ?? 1500);
// A turn that ends like a finished sentence ("Sure. It's Daniel Brooks.") is
// held only this long; the full hold is for turns that trail off ("171 Main
// Street,", "What's the"). The full hold on every turn made each reply 700 ms
// late (demo call Nov 9 2026: 1.6 s median from caller to Ava).
const RELAY_TURN_HOLD_SHORT_MS = Number(process.env.RELAY_TURN_HOLD_SHORT_MS ?? 250);
// "low": only confident, longer speech stops Ava. On "medium" her own voice coming back down the line and small
// room noises cut her off several times on a real call from a quiet room (Nov 18 2026).
const RELAY_INTERRUPT_SENSITIVITY = process.env.RELAY_INTERRUPT_SENSITIVITY || 'low';
// Words the transcriber should expect: the trade's vocabulary and the towns callers live in.
// "Weekdays" is here because it was heard as "Wednesdays" on a real call (Dec 10 2026).
const HINTS = 'Ava,RSE Energy,HVAC,mini split,ductless,heat pump,furnace,boiler,thermostat,generator,Generac,Cummins,maintenance plan,membership,Home Comfort Plan,Energy Efficiency Program,weekdays,weekday mornings,weekday afternoons,weekends,New Jersey,Montclair,Madison,Morristown,Chatham,Summit,Livingston,Millburn,Short Hills,Maplewood,West Orange,Verona,Caldwell,West Caldwell,Glen Ridge,Bloomfield,Parsippany,Florham Park,Mendham,Bernardsville,Basking Ridge,Denville,Randolph,Boonton,Mountain Lakes,Fairfield,Dover,Chester';
// Twilio's tokens-played does not always arrive (demo call Nov 9 2026: the
// line stayed open 8 s after the goodbye). The fail-safe is sized to the
// goodbye itself: time for the voice to start, the words, and a beat.
const GOODBYE_FAILSAFE_MAX_MS = 15000;
const goodbyeFailsafeMs = (text) => Math.min(GOODBYE_FAILSAFE_MAX_MS, 1500 + String(text || '').length * 60 + 1200);
const BACKCHANNEL = /^(mm+-?hm+|mhm+|uh-?huh|yeah|yep|ok(ay)?|right|sure|got it|i see|alright|hm+)[.!?,]*$/i;
const TRANSFER_OFFER_PROMPT = "I'm sorry, it sounds like we're having a communication issue. I can transfer you to a live agent if you'd like. Would you like me to transfer you now?";
const SAME_PROMPT_LIMIT = 3;

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Is this "caller" turn really Ava's own line heard back? Four words or more, at least two thirds of them
 * found in her line in the same order and close together. ("Yes" and "973..." never qualify: too short, or not hers.)
 */
function isEcho(heard, avaLine) {
  const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/).filter(Boolean);
  const h = words(heard);
  const a = words(shapeForSpeech(avaLine));
  if (h.length < 4 || !a.length) return false;
  // Longest run of heard words found in order in Ava's line, starting anywhere.
  let best = 0;
  for (let start = 0; start < a.length; start++) {
    let at = start;
    let hit = 0;
    for (const w of h) {
      const found = a.indexOf(w, at);
      if (found >= 0 && found - at <= 2) { hit++; at = found + 1; }
    }
    if (hit > best) best = hit;
  }
  return best / h.length >= 0.65;
}

/** The TwiML that hands the call to ConversationRelay. */
function relayTwiml({ host, callerNumber }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="https://${host}/twilio/relay-ended">
    <ConversationRelay url="wss://${host}/relay"
      welcomeGreeting="${esc(GREETING.primary)}" welcomeGreetingInterruptible="speech"
      language="en-US" echoPromptFiltering="${RELAY_ECHO_FILTER}" partialPrompts="${RELAY_PARTIAL_PROMPTS}"
      ttsProvider="ElevenLabs" voice="${esc(RELAY_VOICE)}"
      transcriptionProvider="Deepgram" speechModel="flux" eotThreshold="${esc(RELAY_EOT_THRESHOLD)}"
      interruptible="any" interruptSensitivity="${esc(RELAY_INTERRUPT_SENSITIVITY)}" ignoreBackchannel="true"
      dtmfDetection="true" hints="${esc(HINTS)}" events="tokens-played">
      <Parameter name="callerNumber" value="${esc(callerNumber)}" />
    </ConversationRelay>
  </Connect>
</Response>`;
}

/** After the relay ends: transfer when asked, otherwise hang up. */
function relayEndedTwiml({ handoffData, callerNumber, transferNumber }) {
  let handoff = {};
  try { handoff = handoffData ? JSON.parse(handoffData) : {}; } catch (_) { /* not ours */ }
  if (handoff.reason === 'transfer' && transferNumber) {
    const callerId = callerNumber ? ` callerId="${esc(callerNumber)}"` : '';
    // Ava has already said she is connecting the call when handoff.spoken is set; Twilio's own voice stays out of it.
    const announce = handoff.spoken ? '' : '\n  <Say>Transferring you to a team member now.</Say>';
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>${announce}
  <Dial${callerId}>${esc(transferNumber)}</Dial>
</Response>`;
  }
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>';
}

class RelaySession {
  constructor(ws, { llm = null, extractor = null, transferNumber = null, twilioClient = null, baseUrl = null, record = false, twilioAuth = null } = {}) {
    this.twilioAuth = twilioAuth; // { accountSid, authToken } for pulling the recording file
    this.ws = ws;
    this.llm = llm;
    this.transferNumber = transferNumber;
    this.twilioClient = twilioClient;
    this.baseUrl = baseUrl;
    this.record = record;
    this.held = null; // { text, timer }: a finished turn waiting RELAY_TURN_HOLD_MS for a continuation
    // The brain keeps the same getData/getState/intakeLog surface as the state machine, so saving the call is unchanged.
    this.extractor = extractor;
    this.brain = RELAY_BRAIN === 'llm' && extractor ? createRelayBrain({ extractor }) : null;
    this.sm = this.brain || createCallStateMachine();
    this.reading = null; // { text, stale }: a turn the brain is still reading
    this.silences = 0;
    this.silenceTimer = null;
    this.lastWasRecap = false;
    this.recapInterrupted = false;
    this.interruptedSinceSay = false; // Twilio reported the caller talking over Ava's last line
    this.transcript = createTranscriptRecorder();
    this.callSid = null;
    this.sessionId = null;
    this.callerNumber = null;
    this.startedAt = Date.now();
    this.currentPromptText = GREETING.primary;
    this.callCompleted = false;
    this.transferRequested = false;
    this.cleanedUp = false;
    this.promptCounts = { state: null, counts: new Map() };
    this.turns = 0;
    this.goodbyeTimer = null;
    this.lastCallerAt = 0;
    this.transcript.add('ava', GREETING.primary); // Twilio plays the welcomeGreeting
    ws.on('message', (data) => this.onMessage(data));
    ws.on('close', () => this.cleanup().catch((e) => console.error('❌ Relay cleanup error:', e)));
    ws.on('error', (err) => console.error('❌ Relay socket error:', err.message));
  }

  send(obj) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  /** Say one line (one TTS cycle). */
  say(text, { last = true, interruptible = true } = {}) {
    if (!text) return;
    const sinceCaller = this.lastCallerAt ? Date.now() - this.lastCallerAt : null;
    console.log(`🗣️ Relay says${sinceCaller != null ? ` (${sinceCaller} ms after the caller's text)` : ''}: "${text}"`);
    // The voice gets the spoken form (the recap as sentences, digits one at a time); logs and the transcript keep the text.
    const token = shapeForSpeech(text);
    this.cutOff = false;
    this.send(interruptible ? { type: 'text', token, last } : { type: 'text', token, last, interruptible: false, preemptible: false });
  }

  onMessage(data) {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    switch (msg.type) {
      case 'setup':
        this.callSid = msg.callSid;
        this.sessionId = msg.sessionId;
        this.callerNumber = msg.customParameters?.callerNumber || msg.from || null;
        if (this.callerNumber) this.sm.updateData('phone', this.callerNumber);
        // Twilio speaks the greeting; if the caller says nothing after it, nudge.
        this.armSilence(GREETING.primary);
        // While the greeting plays, put the brain's instructions in the model's prompt cache so the
        // first real read is as quick as the rest (RELAY_BRAIN_WARM=off skips it).
        if (this.brain && RELAY_BRAIN_WARM) this.brain.warm();
        console.log(`📞 Relay session ${this.sessionId} call ${this.callSid} from ${(this.callerNumber || '').replace(/(\d{3})\d{4}(\d{4})/, '$1***$2')} voice ${RELAY_VOICE} eot ${RELAY_EOT_THRESHOLD}`);
        if (this.record && this.twilioClient && this.baseUrl) {
          // The audio never reaches us on a relay call: have Twilio record it; src/utils/twilio-recording.js stores it at the end.
          startCallRecording({ twilioClient: this.twilioClient, callSid: this.callSid, statusCallbackUrl: `${this.baseUrl}/twilio/recording-status` })
            .then((sid) => console.log(`🎙️ Twilio recording started (${sid})`))
            .catch((err) => console.error(`❌ Twilio recording could not start: ${err.message}`));
        } else if (this.record) {
          console.warn('⚠️ CALL_RECORDING is on but the Twilio client or PUBLIC_BASE_URL is missing: relay calls are not recorded');
        }
        break;
      case 'prompt':
        // Any speech from the caller, finished or not, means the line is not silent.
        this.silences = 0;
        this.clearSilence();
        // Unfinished prompts only tell us the caller is talking: after a cut-off, the line is not said again over them.
        const quiet = () => { if (this.callCompleted) return; if (this.cutOff) this.armResay(); else this.armSilence(''); };
        if (!msg.last) { quiet(); return; }
        // Twilio dropped every word as an echo of Ava's own voice: nothing was said.
        if (!String(msg.voicePrompt || '').trim()) { quiet(); return; }
        // Ava was cut off and what came back is her own question ("Do you spell the part of" for "Could you spell the
        // part before..."): her voice echoing down the line, not the caller. It is not answered; the line is said again.
        if (this.cutOff && !this.lastWasRecap && !this.callCompleted && isEcho(String(msg.voicePrompt), this.currentPromptText)) {
          console.log(`🔁 Heard Ava's own words back, ignored: "${String(msg.voicePrompt).slice(0, 60)}"`);
          this.armResay(900);
          return;
        }
        this.cutOff = false;
        this.lastCallerAt = Date.now();
        this.holdTurn(String(msg.voicePrompt || ''));
        break;
      case 'interrupt':
        console.log(`🛑 Caller interrupted after ${msg.durationUntilInterruptMs} ms: "${(msg.utteranceUntilInterrupt || '').slice(0, 60)}"`);
        // Cut into the read-back before its end: after the correction the whole read-back is said again.
        if (this.lastWasRecap && !/(right|correct)\?\s*$/i.test(String(msg.utteranceUntilInterrupt || '').trim())) {
          // Cut off in its first few words, the caller heard none of it: marked so that even a plain "yes" gets the full read-back.
          const heard = String(msg.utteranceUntilInterrupt || '').trim().split(' ').filter(Boolean).length;
          this.recapInterrupted = heard < 12 || Number(msg.durationUntilInterruptMs) < 5000 ? 'early' : true;
        }
        this.interruptedSinceSay = true;
        // Something stopped Ava. If no caller words follow (her own voice echoing back, a cough, a door), she says the line again.
        if (!this.callCompleted) { this.cutOff = true; this.armResay(); }
        // The goodbye is sent uninterruptible; if it was cut off anyway, say it once more.
        if (this.callCompleted && !this.transferRequested && this.goodbyeText && !this.goodbyeRepeated) {
          this.goodbyeRepeated = true;
          if (this.goodbyeTimer) clearTimeout(this.goodbyeTimer);
          this.goodbyeTimer = setTimeout(() => {
            this.say(this.goodbyeText, { interruptible: false });
            this.goodbyeTimer = setTimeout(() => this.endCall('goodbye_failsafe'), goodbyeFailsafeMs(this.goodbyeText));
          }, 1200);
        }
        break;
      case 'dtmf':
        console.log(`🔢 DTMF ${msg.digit}`);
        if (msg.digit === '0' && !this.transferRequested && !this.callCompleted) {
          this.clearSilence();
          if (this.brain) this.deliver({ say: 'Sure, one moment while I connect you.', transfer: true });
          else this.transfer('dtmf');
        }
        break;
      case 'tokens-played':
        if (this.callCompleted && !this.transferRequested) this.endCall('goodbye_played');
        break;
      case 'error':
        console.error(`❌ Relay error from Twilio: ${msg.description}`);
        break;
      default:
        break;
    }
  }

  /** Hold a finished turn briefly; a continuation that lands in the window is merged into it. */
  holdTurn(text) {
    const t = String(text || '').trim();
    if (!t) return;
    if (this.held) {
      clearTimeout(this.held.timer);
      this.held.text = `${this.held.text} ${t}`;
      console.log(`🧷 Caller kept going - merged: "${this.held.text.slice(0, 80)}"`);
    } else {
      this.held = { text: t, timer: null };
    }
    if (!RELAY_TURN_HOLD_MS) return this.flushHeld();
    // Start reading the turn now: by the time the hold is over the answer is usually ready.
    if (this.brain && !this.callCompleted && !this.reading) this.brain.prepare(this.held.text);
    // "No." + "That's it." + "Thanks so much.": a one- or two-word turn is often only the start (second demo call).
    const finished = /[.!?]["')\]]*$/.test(this.held.text) && this.held.text.split(/\s+/).length >= 3;
    // A name being spelled comes in pieces ("V, A, N..." then "C, A, U..."): wait longer for the rest.
    // The same when the caller is spelling without being asked: the turn so far ends in letters said one at a time.
    const midSpelling = /(^|[\s,.-])[A-Za-z]([\s,.-]+[A-Za-z]){2,}[\s,.]*$/.test(this.held.text);
    const spelling = midSpelling || (this.brain && typeof this.brain.slot === 'function' && ['name_spelling', 'email_spelling'].includes(this.brain.slot()));
    this.held.timer = setTimeout(() => this.flushHeld(), spelling ? Math.max(RELAY_SPELL_HOLD_MS, RELAY_TURN_HOLD_MS) : finished ? Math.min(RELAY_TURN_HOLD_SHORT_MS, RELAY_TURN_HOLD_MS) : RELAY_TURN_HOLD_MS);
  }

  flushHeld() {
    if (!this.held) return;
    const { text, timer } = this.held;
    if (timer) clearTimeout(timer);
    this.held = null;
    this.handleTurn(text);
  }

  /** A caller turn on a brain call: read it, then say what the brain decided. */
  brainTurn(text) {
    const said = text.trim();
    if (!said) return;
    console.log(`📝 User said: "${said}"`);
    this.transcript.add('caller', said);
    if (this.callCompleted) return;
    this.turns++;
    this.clearSilence();
    // The caller went on while the last piece was still being read: drop that read and take the whole thing.
    let whole = said;
    if (this.reading) { this.reading.stale = true; whole = `${this.reading.text} ${said}`; console.log(`🧷 Caller kept going during the read - merged: "${whole.slice(0, 80)}"`); }
    const job = { text: whole, stale: false, acked: false };
    this.reading = job;
    // Reading a turn takes the model the better part of a second, and the voice needs as long again to
    // start: about two seconds of nothing on a real call (Nov 17 2026). A receptionist says "Okay" while
    // she writes. So does Ava: the word goes out at once and her answer follows in the same breath.
    if (RELAY_EARLY_ACK_MS >= 0 && this.brain.willRead(said) && said.split(/\s+/).length >= 3 && !/\?\s*$/.test(said)) {
      job.ackTimer = setTimeout(() => {
        if (job.stale || this.reading !== job || this.callCompleted) return;
        job.acked = true;
        this.send({ type: 'text', token: 'Okay. ', last: false });
      }, RELAY_EARLY_ACK_MS);
    }
    const interruptedRecap = this.recapInterrupted;
    this.recapInterrupted = false;
    const overlap = this.interruptedSinceSay;
    this.interruptedSinceSay = false;
    this.brain.handle(whole, { interruptedRecap, overlap, stale: () => job.stale })
      .then((out) => {
        if (job.ackTimer) clearTimeout(job.ackTimer);
        if (job.stale || (out && out.stale)) return;
        this.reading = null;
        // "Okay." is already on its way: the answer does not open with a second acknowledgement.
        if (job.acked && out && out.say) out = { ...out, spoken: out.say.replace(/^(Got it|Okay|Thanks|Thank you)[.,]\s+/, '').replace(/^./, (c) => c.toUpperCase()) };
        // "Um." / "Hold on.": the caller is not done. Say nothing; the silence timer nudges if nothing follows.
        if (out && out.wait) {
          console.log('⏳ Caller is mid-thought: waiting');
          if (out.nudge) {
            // A broken-off answer (half a phone number): give it a moment, then ask again.
            this.clearSilence();
            this.silenceTimer = setTimeout(() => { this.silenceTimer = null; if (!this.callCompleted && !this.held && !this.reading) this.deliver(this.brain.nudged(out.nudge)); }, out.nudgeMs || 2500);
          } else this.armSilence('');
          return;
        }
        this.deliver(out);
      })
      .catch((err) => {
        if (job.stale) return;
        this.reading = null;
        console.error(`❌ Brain turn failed: ${err.stack || err.message}`);
        this.deliver({ say: 'Sorry, could you say that once more?' });
      });
  }

  /** Speak a brain decision; end or transfer the call when it says so. */
  deliver(out) {
    if (!out || !out.say || this.callCompleted) return;
    const text = out.say;
    this.currentPromptText = text;
    this.sm.intakeLog('prompt', { prompt: text.substring(0, 120) });
    this.transcript.add('ava', text);
    this.lastWasRecap = Boolean(out.recap);
    if (out.transfer) {
      this.callCompleted = true;
      this.say(text, { interruptible: false });
      // Let her finish the sentence, then hand the call to the office line.
      this.goodbyeTimer = setTimeout(() => this.transfer('asked', { spoken: true }), estimateSpeakMs(text));
      return;
    }
    if (out.end) {
      this.callCompleted = true;
      this.goodbyeText = text;
      this.say(text, { interruptible: false });
      this.goodbyeTimer = setTimeout(() => this.endCall('goodbye_failsafe'), text === SAFETY.emergency_response ? 4000 : goodbyeFailsafeMs(text));
      return;
    }
    this.say(out.spoken || text);
    this.armSilence(shapeForSpeech(text));
  }

  /** After a cut-off: wait for the caller's words; if none come, say the interrupted line once more (twice at most per line). */
  armResay(afterMs = RELAY_RESAY_MS) {
    this.clearSilence();
    if (!RELAY_RESAY_MS || !this.currentPromptText || this.resayFor === this.currentPromptText && this.resays >= 2) return this.armSilence('');
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null;
      if (this.callCompleted || this.held || this.reading || !this.cutOff) return;
      this.cutOff = false;
      this.recapInterrupted = false; // nobody corrected anything: the line is simply said again
      this.interruptedSinceSay = false;
      if (this.resayFor !== this.currentPromptText) { this.resayFor = this.currentPromptText; this.resays = 0; }
      this.resays++;
      console.log(`🔁 Cut off with no caller words: saying the line again (${this.resays})`);
      this.say(this.currentPromptText);
      this.armSilence(shapeForSpeech(this.currentPromptText));
    }, afterMs);
  }

  // ----- The caller says nothing -----
  armSilence(spoken) {
    this.clearSilence();
    if (!RELAY_SILENCE_MS || this.callCompleted) return;
    this.silenceTimer = setTimeout(() => this.onSilence(), estimateSpeakMs(spoken) + RELAY_SILENCE_MS);
  }

  clearSilence() {
    if (this.silenceTimer) { clearTimeout(this.silenceTimer); this.silenceTimer = null; }
  }

  onSilence() {
    this.silenceTimer = null;
    if (this.callCompleted || this.held || this.reading) return;
    this.silences++;
    console.log(`🔇 Caller silent (${this.silences} in a row)`);
    if (this.brain) return this.deliver(this.brain.onSilence(this.silences));
    this.sm.intakeLog('state_event', { event: 'silence', count: this.silences });
    if (this.silences >= 3) {
      const bye = "I'm not able to hear you, so I'll hang up for now. Please call us back anytime. Goodbye.";
      this.callCompleted = true;
      this.goodbyeText = bye;
      this.transcript.add('ava', bye);
      this.say(bye, { interruptible: false });
      this.goodbyeTimer = setTimeout(() => this.endCall('goodbye_failsafe'), goodbyeFailsafeMs(bye));
      return;
    }
    const question = this.turns === 0 ? GREETING.silence_fallback : `Are you still there? ${this.sm.getNextPrompt() || this.currentPromptText || ''}`.trim();
    this.transcript.add('ava', question);
    this.say(question);
    this.armSilence(question);
  }

  handleTurn(text) {
    if (this.brain) return this.brainTurn(text);
    let transcript = text.trim();
    if (!transcript) return;
    this.clearSilence();
    console.log(`📝 User said: "${transcript}"`);
    this.sm.intakeLog('transcript', { transcript: transcript.substring(0, 100) });
    this.transcript.add('caller', transcript);
    if (this.callCompleted) return;
    this.turns++;

    const sm = this.sm;
    const state = sm.getState();
    const normalized = normalizeSpokenNumbers(transcript, { cardinals: state === STATES.PHONE || state === STATES.ADDRESS });
    if (normalized !== transcript) { console.log(`🔢 Numbers normalised: "${normalized}"`); transcript = normalized; }
    const lower = transcript.toLowerCase();

    if (BACKCHANNEL.test(transcript) && !/\b(is that (right|correct)|is everything correct)\?\s*$/i.test(this.currentPromptText || '')) {
      console.log(`🤫 Backchannel ignored: "${transcript}"`);
      return;
    }
    if (detectRealPersonRequest(transcript, state)) {
      console.log('🚨 Real person requested');
      return this.transfer('asked');
    }
    const explicitRepeat = /\b(repeat|say that again|say again|come again|didn'?t hear|can'?t hear|anybody there|anyone there)\b/i.test(lower);
    const bareHello = /^\W*(hello|hey|hi|hiya)(\W+(hello|hey|hi|there|ava|anybody|anyone))*\W*$/i.test(lower);
    if (((transcript.length < 35 && bareHello) || explicitRepeat) && ![STATES.CONFIRMATION, STATES.CLOSE, STATES.ENDED].includes(state)) {
      return this.speakPrompt(this.currentPromptText || sm.getNextPrompt());
    }

    const data = sm.getData();
    const analysis = {};
    if ((state === STATES.GREETING || state === STATES.INTENT) && !data.intent) {
      const r = classifyIntent(lower);
      if (r && typeof r === 'object') { analysis.intent = r.intent; analysis.isNewInstallation = r.isNew; }
      else if (r) analysis.intent = r;
      if (analysis.intent) console.log(`📋 Detected intent: ${analysis.intent}`);
    }

    const result = sm.processInput(transcript, analysis);
    console.log(`📍 State machine result: nextState=${result.nextState}, action=${result.action}`);

    if (result.action === 'end' || result.action === 'end_call') {
      const goodbye = result.prompt || CLOSE.goodbye;
      sm.updateData('_closeStateReached', true);
      this.callCompleted = true;
      sm.intakeLog('prompt', { prompt: goodbye.substring(0, 120) });
      this.transcript.add('ava', goodbye);
      // The caller's "thanks so much" cut the goodbye off after 11 ms and the call ended in silence (second demo call).
      this.goodbyeText = goodbye;
      this.say(goodbye, { interruptible: false });
      // Twilio reports tokens-played when the goodbye has been heard; end then, or at the fail-safe.
      this.goodbyeTimer = setTimeout(() => this.endCall('goodbye_failsafe'), goodbye === SAFETY.emergency_response ? 4000 : goodbyeFailsafeMs(goodbye));
      return;
    }
    if (result.action === 'wait') return;
    if (result.prompt) return this.speakPrompt(result.prompt);
    if (result.action === 'redirect_out_of_scope') return this.speakPrompt(OUT_OF_SCOPE.general);
    if (result.action === 'transfer_after_prompt') return this.transfer('script');
    if (result.action === 'classify_intent') return this.naturalReply(transcript, 'classify_intent');
    if (result.action === 'answer_question' || result.action === 'handle_correction') {
      if (sm.getState() === STATES.CLOSE) { sm.updateData('_anythingElsePrompted', false); return this.naturalReply(transcript, result.action); }
      const fallback = sm.getNextPrompt();
      return fallback ? this.speakPrompt(fallback) : this.naturalReply(transcript, result.action);
    }
    const fallback = sm.getNextPrompt();
    if (fallback) this.speakPrompt(fallback);
  }

  speakPrompt(prompt) {
    if (!prompt) return;
    const st = this.sm.getState();
    if (this.promptCounts.state !== st) this.promptCounts = { state: st, counts: new Map() };
    const seen = (this.promptCounts.counts.get(prompt) || 0) + 1;
    this.promptCounts.counts.set(prompt, seen);
    if (seen > SAME_PROMPT_LIMIT && prompt !== TRANSFER_OFFER_PROMPT) {
      console.warn(`🔁 Loop detected: "${prompt.slice(0, 50)}" asked ${seen} times in ${st}`);
      this.sm.intakeLog('state_event', { event: 'loop_break', state: st, prompt: prompt.substring(0, 80) });
      if (st === STATES.CONFIRMATION) { this.sm.transitionTo(STATES.CLOSE); return this.speakPrompt(CLOSE.anything_else); }
      return this.transfer('loop');
    }
    this.currentPromptText = prompt;
    this.sm.intakeLog('prompt', { prompt: prompt.substring(0, 120) });
    this.transcript.add('ava', prompt);
    this.say(prompt);
    this.armSilence(shapeForSpeech(prompt));
  }

  async naturalReply(userInput, action) {
    const sm = this.sm;
    if (!this.llm) return this.speakPrompt(sm.getNextPrompt() || 'I can take your information and have someone follow up. How can I help?');
    const data = sm.getData();
    const forbidden = 'FORBIDDEN - NEVER SAY: "next week" or "this week"; "lock in a time" or "get you scheduled"; any day confirmation; "we\'ll confirm everything"; "let me pull up available times"; any scheduling language; technician, tech, appointment. You do NOT schedule. You only collect information. Never quote prices. Plain spoken text only: no lists, no markdown, no emojis.';
    let instruction;
    if (action === 'classify_intent') {
      instruction = `Caller said: "${userInput}"\n\nFigure out what they need. Allowed services only: HVAC (heating, AC, service, maintenance, installation, upgrades), generators, the Energy Efficiency Program, memberships (Home Comfort Plans), existing projects. If they mention something else (solar, electrical, plumbing), say: "We specialize in HVAC, generators, and the Energy Efficiency Program. I can help with that if you need."\n\nRespond with a quick acknowledgement and ONE clarifying question about their need. Keep it to one short sentence if you can, two at most.\n${forbidden}`;
    } else if (action === 'answer_question') {
      instruction = `Caller asked: "${userInput}"\n\nAnswer briefly. You are intake only: do not schedule or promise times. If you don't know specifics, say "I can take your info and have someone follow up." Then ask: "${CLOSE.anything_else}" One or two short sentences, then that question. No more.\n${forbidden}`;
    } else {
      instruction = `Caller is correcting something: "${userInput}"\n\nCurrent info: name ${data.firstName || ''} ${data.lastName || ''}; phone ${data.phone || 'not yet'}; email ${data.email || 'not yet'}; address ${data.address || 'not yet'}.\nAsk what needs fixing, confirm briefly, move on. One short sentence if possible.\n${forbidden}`;
    }
    const history = this.transcript.turns().slice(-8).map((t) => ({ role: t.speaker === 'ava' ? 'assistant' : 'user', content: t.text }));
    while (history.length && history[0].role !== 'user') history.shift();
    if (!history.length || history[history.length - 1].role !== 'user') history.push({ role: 'user', content: userInput });
    history.push({ role: 'user', content: instruction });
    const t0 = Date.now();
    try {
      // Sentences stream to Twilio as they come; the last one closes the TTS cycle.
      const pending = [];
      const full = await this.llm.reply({
        system: SYSTEM_PROMPT, messages: history, maxTokens: 160,
        onSentence: (s) => { if (pending.length === 0) console.log(`💬 LLM first sentence ${Date.now() - t0} ms`); pending.push(s); if (pending.length > 1) this.send({ type: 'text', token: `${pending.shift()} `, last: false }); },
      });
      const tail = pending.length ? pending.join(' ') : full;
      this.send({ type: 'text', token: tail, last: true });
      this.currentPromptText = full;
      this.transcript.add('ava', full);
      console.log(`📜 AI said: "${full}"`);
    } catch (err) {
      console.error(`❌ Reply generation failed: ${err.message}`);
      this.speakPrompt(sm.getNextPrompt() || CLOSE.anything_else);
    }
  }

  transfer(why, { spoken = false } = {}) {
    if (this.transferRequested) return;
    this.transferRequested = true;
    this.callCompleted = true;
    this.clearSilence();
    this.sm.intakeLog('state_event', { event: 'transfer', reason: why });
    console.log(`📞 Transfer requested (${why}) -> ending relay with hand-off`);
    this.send({ type: 'end', handoffData: JSON.stringify({ reason: 'transfer', callerNumber: this.callerNumber, spoken }) });
  }

  endCall(why) {
    this.clearSilence();
    if (this.goodbyeTimer) { clearTimeout(this.goodbyeTimer); this.goodbyeTimer = null; }
    console.log(`📞 Ending relay (${why})`);
    this.sm.intakeLog('state_event', { event: 'hangup_executed', reason: why });
    this.send({ type: 'end' });
  }

  async cleanup() {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    if (this.goodbyeTimer) clearTimeout(this.goodbyeTimer);
    if (this.held && this.held.timer) clearTimeout(this.held.timer);
    this.clearSilence();
    if (this.reading) this.reading.stale = true;
    let data = this.sm.getData();
    const currentState = this.sm.getState();
    // Brain calls store fields already cleaned by the turn reader; the post-call clean-up pass is for the old path.
    if (!this.brain) data = await cleanCallData(data);
    console.log(`📋 Relay call done: state ${currentState}, ${this.turns} caller turns, ${Math.round((Date.now() - this.startedAt) / 1000)} s`);
    // Whether the brain's instructions were really served from the model's cache (the warm-up at call
    // start only pays off if they were): cached tokens of all input tokens, over the process so far.
    try {
      const u = this.extractor && this.extractor.usage;
      if (u) console.log(`🧠 Brain usage so far: ${u.calls} reads, ${u.input} input tokens, ${u.cacheRead} read from cache, ${u.cacheWrite || 0} written to cache`);
    } catch (_) { /* logging only */ }
    const callId = this.callSid || `RELAY-${Date.now()}`;
    // Test calls (staging, a laptop, the test caller's numbers) go to Neon only, never to RSE's Sheet.
    if (skipsOfficeSideEffects(this.callerNumber) || isSmokeCaller(this.callerNumber)) {
      console.log('🧪 Test call: skipping the Google Sheets row');
    } else {
      logCallIntake(data, currentState, { callId, callerNumber: this.callerNumber, wasTransferred: this.transferRequested })
        .catch((err) => console.error('❌ Failed to log to Google Sheets:', err.message));
    }
    const endedAt = Date.now();
    const recordingWanted = this.record && this.twilioClient && this.twilioAuth && this.callSid;
    const saved = await saveCallToDb(data, currentState, {
      callId, twilioCallSid: this.callSid, callerNumber: this.callerNumber, wasTransferred: this.transferRequested,
      startedAt: this.startedAt, endedAt,
      environment: process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT || 'local',
      transcript: this.transcript.turns(),
    }).catch((err) => console.error('❌ Call DB save rejected unexpectedly:', err.message));
    // Call review (CALL_REVIEW=on). With a recording, the review waits for the transcript taken from it
    // (src/utils/twilio-recording.js starts it); this timer is the fallback if no recording ever arrives.
    // Without a recording the server's own transcript is reviewed. A reviewed call is never reviewed twice.
    if (saved && saved.id) {
      const reviewer = require('./review/call-reviewer');
      if (reviewer.enabled) {
        const t = setTimeout(() => reviewer.reviewCall(saved.id).catch(() => {}), recordingWanted ? 120000 : 0);
        if (typeof t.unref === 'function') t.unref();
      }
    }
    if (recordingWanted) {
      // Belt and braces: Twilio's "recording ready" callback once went to the
      // wrong host (staging's PUBLIC_BASE_URL pointed at production, Nov 4
      // 2026) and the call stayed without a recording. Poll for it too; the
      // insert is idempotent, so callback and poll never store it twice.
      setTimeout(() => {
        ingestCallRecordingsByPolling({ twilioClient: this.twilioClient, callSid: this.callSid, accountSid: this.twilioAuth.accountSid, authToken: this.twilioAuth.authToken })
          .then((r) => console.log(r.ok ? `🎙️ Recording pulled for call ${r.callRowId} (${r.seconds} s)` : `⚠️ Recording poll: ${r.reason || JSON.stringify(r.saved)}`))
          .catch((err) => console.error(`❌ Recording poll crashed: ${err.message}`));
      }, 8000);
    }
  }
}

module.exports = { relayTwiml, relayEndedTwiml, RelaySession, RELAY_VOICE, RELAY_BRAIN, isEcho };
