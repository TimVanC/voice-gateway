/**
 * RSE Energy Group - AI Receptionist Server
 *
 * CANONICAL RULES: See project root cursor-rules.md. Rules file wins over any conflicting implementation.
 * TTS lifecycle: no state transitions while TTS active; hangup only after final TTS + buffer. Model session isolated per call.
 * Terminal: _callCompleted = true → no further parsing or TTS; hangup only.
 */

require("dotenv").config();

const express = require("express");
const { WebSocket, WebSocketServer } = require("ws");
const http = require("http");
const twilio = require("twilio");
const { BASE_URL } = require('./config/baseUrl');

// ============================================================================
// IMPORTS
// ============================================================================
const { SYSTEM_PROMPT, GREETING, STATES, INTENT_TYPES, NEUTRAL, OUT_OF_SCOPE, CLOSE, SAFETY, CONFIRMATION } = require('./scripts/rse-script');
const { VAD_CONFIG, BACKCHANNEL_CONFIG, LONG_SPEECH_CONFIG, FILLER_CONFIG } = require('./config/vad-config');
const { createCallStateMachine } = require('./state/call-state-machine');
const { createBackchannelManager, createMicroResponsePayload } = require('./utils/backchannel');
const { classifyIntent, detectRealPersonRequest } = require('./utils/intent-classifier');
const { isLikelySilenceHallucination, isClearYesOrNo, transcriptMatchesExpected } = require('./utils/transcript-filters');
const { TRANSCRIPT_WAIT_CEILING_MS, decideWatchdogAction, transcriptSupersedesRecovery } = require('./utils/dead-air-watchdog');
const { createTwilioSignatureValidator } = require('./utils/twilio-security');
const { logCallIntake } = require('./utils/google-sheets-logger');
const { sendCallSummaryEmail } = require('./utils/email-sender');
const { cleanCallData } = require('./utils/data-cleanup');
const { saveCall: saveCallToDb, saveRecording, pruneOldRecordings, createTranscriptRecorder, isTestCallerNumber, isProductionEnvironment } = require('./utils/call-db');
const { TrackRecorder } = require('./utils/track-recorder');
const callReviewer = require('./review/call-reviewer');  // CALL_REVIEW=on: Claude reviews each saved call, findings become tickets

// Call recording (CALL_RECORDING=on): both sides of every call are kept in
// memory as the mu-law frames pass through and stored on the call's Neon row
// at hang-up (src/utils/call-db.js saveRecording), where the web app plays
// them. Nothing is said to the caller. Recordings older than
// CALL_RECORDING_KEEP_DAYS (default 30) are deleted by the daily check.
const CALL_RECORDING = (process.env.CALL_RECORDING || '').toLowerCase() === 'on';
const CALL_RECORDING_KEEP_DAYS = Number(process.env.CALL_RECORDING_KEEP_DAYS || 30);
const { startDailyCheckSchedule, parseTimes, defaultHealthUrl } = require('./monitor/schedule');
const { runDailyCheck } = require('./monitor/daily-check');
const smokeCall = require('./monitor/smoke-call');

// ============================================================================
// CONFIGURATION
// ============================================================================
const PORT = process.env.PORT || 8080;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime?model=gpt-realtime";
const VERBOSE_DEBUG = process.env.VERBOSE_DEBUG === 'true';  // Gate noisy logs (audio progress, keep-alive, heartbeat)

// Twilio configuration for transfers
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TRANSFER_PHONE_NUMBER = process.env.TRANSFER_PHONE_NUMBER; // Phone number to transfer to
const twilioClient = TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN 
  ? twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
  : null;

// Voice configuration
// Primary: sage (deeper female voice), Fallback: shimmer
const OPENAI_VOICE_PRIMARY = process.env.OPENAI_REALTIME_VOICE || "sage";
const OPENAI_VOICE_FALLBACK = "shimmer";

// Validate API key
if (!OPENAI_API_KEY) {
  console.error("❌ Missing OPENAI_API_KEY environment variable");
  process.exit(1);
}

// ============================================================================
// SERVER SETUP
// ============================================================================
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ============================================================================
// HEALTH ENDPOINT
// ============================================================================
app.get("/health", (req, res) => {
  res.json({ 
    status: "healthy", 
    service: "RSE Voice Gateway",
    voice: OPENAI_VOICE_PRIMARY,
    fallback_voice: OPENAI_VOICE_FALLBACK,
    // Last daily smoke call (src/monitor/smoke-call.js): read by the GitHub
    // Actions backup of the daily check, which relays it in its email.
    smoke_call: smokeCall.healthSummary()
  });
});

// ============================================================================
// TWILIO WEBHOOK SIGNATURE VALIDATION (fail-closed)
// Rejects any request without a valid X-Twilio-Signature — without this,
// anyone who finds the URL can open OpenAI sessions or trigger dial-outs.
// ============================================================================
const twilioWebhookGuard = createTwilioSignatureValidator({
  authToken: TWILIO_AUTH_TOKEN,
  baseUrl: BASE_URL
});

// ============================================================================
// TWILIO WEBHOOK - RETURNS TWIML TO START STREAM
// ============================================================================
app.post("/twilio/voice", twilioWebhookGuard, (req, res) => {
  console.log("\n📞 Incoming call");
  console.log(`From: ${req.body.From?.replace(/(\d{3})\d{4}(\d{4})/, '$1***$2') || 'Unknown'}`);
  
  const host = req.headers.host;
  const protocol = host?.includes("localhost") ? "ws" : "wss";
  
  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${protocol}://${host}/stream">
      <Parameter name="callerNumber" value="${req.body.From || ''}" />
    </Stream>
  </Connect>
</Response>`);
});

// ============================================================================
// TWILIO TRANSFER ENDPOINT
// ============================================================================
app.post("/twilio/transfer", twilioWebhookGuard, (req, res) => {
  console.log("🔄 Transfer endpoint called");
  const response = new twilio.twiml.VoiceResponse();
  response.say("Transferring you to a real person now.");
  if (TRANSFER_PHONE_NUMBER) {
    const callerNum = req.query.callerNumber || req.body.callerNumber;
    const dialOptions = callerNum ? { callerId: callerNum } : {};
    response.dial(dialOptions, TRANSFER_PHONE_NUMBER);
  } else {
    response.say("I'm sorry, the transfer service is not configured. Please call back during business hours.");
  }
  res.type("text/xml").send(response.toString());
});

// ============================================================================
// WEBSOCKET HANDLER - MAIN CALL LOGIC
// ============================================================================
wss.on("connection", (twilioWs, req) => {
  // The daily smoke call's own stream (src/monitor/smoke-call.js): Twilio
  // sends us what Ava says on a call this server placed to her number.
  // Handled apart from the call logic below, which is untouched.
  if (smokeCall.isSmokeStreamRequest(req)) {
    console.log(`📞 New connection on ${smokeCall.STREAM_PATH} (daily smoke call)`);
    smokeCall.handleStream(twilioWs, req);
    return;
  }
  console.log("📞 New connection");
  
  // ============================================================================
  // CALL SESSION STATE
  // ============================================================================
  let streamSid = null;
  let callSid = null;  // Store call SID for transfers
  let callerNumber = null;  // Store caller number for logging
  const transcriptRecorder = createTranscriptRecorder();  // Ordered caller/Ava turns, saved to the DB at hang-up
  const callRecorder = CALL_RECORDING && process.env.DATABASE_URL ? new TrackRecorder() : null;  // Both sides' audio, stored at hang-up
  let recordingStartedAt = null;  // Time base for the recording (the stream's start event)
  let dbSaveStarted = false;  // cleanup() can run twice (stop + close); write the DB row once
  let openaiWs = null;
  let transferRequested = false;  // Track if transfer has been requested
  let baseUrl = BASE_URL || null;  // Store base URL for transfers (from config/baseUrl.js)
  
  // Determine base URL for transfers if not set from config/environment
  if (!baseUrl && req && req.headers && req.headers.host) {
    const protocol = req.headers.host.includes("localhost") ? "http" : "https";
    baseUrl = `${protocol}://${req.headers.host}`;
  }
  let paceTimer = null;
  let keepAliveTimer = null;
  let audioPacketsForwarded = 0;  // Track audio forwarding for debugging
  let silenceTimer = null;
  let lastActivityTime = Date.now();
  
  // Audio buffer for pacing
  let playBuffer = Buffer.alloc(0);
  let audioFramesSent = 0;  // Track frames sent for debugging
  let responseInProgress = false;
  let audioStreamingStarted = false;
  let tts_active = false;  // TTS guardrail: true from response start until buffer emptied; no state change while true
  let totalAudioBytesSent = 0;  // Track total audio generated in current response
  let playedAudioBytesSent = 0;  // Track audio bytes actually forwarded to Twilio
  let currentResponseId = null;  // Track current OpenAI response ID for cancellation
  const cancelledResponseIds = new Set();  // Track cancelled response IDs to drop stale deltas
  let waitingForTranscription = false;  // Set when speech stops, cleared when transcript arrives
  let transcriptWaitStartedAt = 0;      // When the caller stopped speaking (the watchdog's transcript ceiling counts from here)
  let suppressAutoResponseWhileTranscribing = false;  // Drop OpenAI auto-response while waiting for transcript
  let pendingUserInput = null;  // Queue for input that arrives while response is in progress
  let pendingUserInputMeta = { queuedAtMs: 0, reason: null };
  
  // TTS failure detection and recovery
  let currentPromptText = null;  // Track the prompt text being sent
  let promptRetryCount = {};  // Track retry attempts per prompt (by prompt text)
  let lastAudioDeltaTime = null;  // Track when last audio delta arrived
  let audioCompletionTimeout = null;  // Timeout to detect if audio stops mid-sentence
  let expectedTranscript = null;  // Expected transcript for current prompt
  let actualTranscript = null;  // Store actual transcript received from OpenAI
  let audioDoneReceived = false;  // Track if response.output_audio.done was received
  let hallucinationCount = 0;  // Track consecutive hallucinations for same prompt
  let lastHallucinationPrompt = null;  // Track which prompt is hallucinating
  const TTS_FAILURE_TIMEOUT_MS = 8000;  // 8 seconds - if no audio for this long, consider it failed
  const MAX_RETRIES_PER_PROMPT = 2;  // Max retries before offering transfer for communication failures
  const MAX_HALLUCINATION_RETRIES = 3;  // Max hallucination retries before skipping to next state
  const TRANSFER_OFFER_PROMPT = "I'm sorry, it sounds like we're having a communication issue. I can transfer you to a live agent if you'd like. Would you like me to transfer you now?";
  let transferOfferPending = false;
  const GOODBYE_BUFFER_MS = 4000;
  const EMERGENCY_DISCONNECT_MS = 0; // Emergency redirect: hang up immediately after playback drains
  const CLOSING_FAILSAFE_MS = 15000;  // If closing state active longer than 15s, force hangup (goodbye ~8s audio + 4s buffer)
  let closingFailsafeTimer = null;
  let endingDisconnectTimer = null;
  let endingDisconnectDelayMs = GOODBYE_BUFFER_MS; // Dynamic per ending prompt (normal goodbye vs emergency redirect)
  let goodbyeCompletedWaitingForBuffer = false;  // Set when goodbye response.done status=completed; disconnect after buffer empties + GOODBYE_BUFFER_MS
  let _callCompleted = false;  // Terminal state: closing ran once; no further TTS or logic, hangup only
  
  // State machine for this call
  const stateMachine = createCallStateMachine();
  
  // Backchannel manager for this call
  const backchannel = createBackchannelManager();
  
  // ============================================================================
  // CHATGPT-STYLE TURN-TAKING STATE
  // ============================================================================
  let speechStartTime = null;         // When caller started speaking
  let lastSpeechDurationMs = 0;       // Most recent detected speech duration
  let longSpeechTimer = null;         // Timer for long-speech backchanneling
  let longSpeechBackchannelSent = false;  // Only one backchannel per turn
  let assistantTurnCount = 0;         // Track turns for filler spacing
  
  // ============================================================================
  // VOICE SELECTION (one voice per call, no changes mid-call)
  // ============================================================================
  let callVoice = OPENAI_VOICE_PRIMARY;  // Start with primary, fallback on error
  let voiceInitialized = false;          // Prevent re-initialization
  let currentSilenceDuration = VAD_CONFIG.silence_default;  // Dynamic silence
  
  // ============================================================================
  // GREETING STATE
  // ============================================================================
  let greetingSent = false;              // Track if greeting was sent
  let greetingSentTime = null;          // When greeting was sent (ignore early transcripts)
  let callConnectedTime = null;          // Track when call connected (for phantom speech protection)
  const CALL_SETTLING_MS = 2000;         // Ignore speech in first 2 seconds (line noise/artifacts)
  const GREETING_GUARD_MS = 5000;       // Don't process user input for 5s after greeting so user can hear intro
  let rejectNextResponseDueToGreetingGuard = false;  // When we ignore early transcript, reject model's reply (no generator question)
  
  // ============================================================================
  // DEAD-AIR WATCHDOG. Armed in two situations:
  //  (a) speech_end — the caller spoke, we owe a reply within WATCHDOG_MS.
  //  (b) a response died without delivering the scripted prompt (cancelled
  //      with nothing in flight, or completed with a transcript that clearly
  //      is not the prompt). Before (b) existed, those paths had no net
  //      faster than the 20s keep-alive — observed as 22s of dead air.
  // Any legitimate follow-up (new prompt, response.created) clears it.
  // While the caller's transcript is still pending the watchdog holds
  // instead of re-asking (see utils/dead-air-watchdog.js): transcription
  // regularly takes longer than DEAD_AIR_RECOVERY_MS, and a re-ask sent then
  // collides with the answer. It gives up on the transcript at
  // TRANSCRIPT_WAIT_CEILING_MS after speech end so a lost one still recovers.
  // ============================================================================
  let watchdogTimer = null;
  // Both overridable (ms) for local harness runs that force the watchdog to
  // fire before the transcript arrives; production uses the defaults.
  const WATCHDOG_MS = Number(process.env.WATCHDOG_MS) || 3000;              // after caller speech
  const DEAD_AIR_RECOVERY_MS = Number(process.env.DEAD_AIR_RECOVERY_MS) || 4000;  // after a dead response (headroom for late transcripts)
  const MAX_DEAD_AIR_RECOVERIES = 3;     // per call; cap reached → offer live agent
  let deadAirRecoveries = 0;
  let recoveryPromptInFlight = false;    // The watchdog's re-ask is being spoken; a transcript landing now cuts it off
  let supersededRecoveryResponseId = null;  // Re-ask cut off by a transcript: its response.done is stale, ignore it
  let recoveryCutPending = null;         // Answer held until the re-ask's response.created arrives (then it is cancelled and the answer acted on)
  let recoveryCutTimer = null;           // Bound on that hold, in case response.created never comes
  const RECOVERY_CUT_HOLD_MS = 2000;

  function clearRecoveryCutHold() {
    if (recoveryCutTimer) { clearTimeout(recoveryCutTimer); recoveryCutTimer = null; }
    const held = recoveryCutPending;
    recoveryCutPending = null;
    return held;
  }

  // Cancel the watchdog re-ask (created or being created) because the caller
  // answered it: its late response.done / transcript.done are then ignored.
  function cutRecoveryPrompt(responseId, why) {
    recoveryPromptInFlight = false;
    supersededRecoveryResponseId = responseId || null;
    cancelResponseAudio("recovery_superseded_by_transcript", responseId, {
      sendCancelToOpenAI: true,
      stopTwilioPlayback: true
    });
    stateMachine.intakeLog('state_event', { event: 'recovery_prompt_superseded', why, response_id: responseId || null });
    currentResponseId = null;
    currentPromptText = null;
    expectedTranscript = null;
    actualTranscript = null;
    audioDoneReceived = false;
  }

  function clearWatchdog() {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function armWatchdog(delayMs, reason, isDeadAirRecovery = false) {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      const waitedMs = transcriptWaitStartedAt ? Date.now() - transcriptWaitStartedAt : 0;
      const decision = decideWatchdogAction({
        callCompleted: _callCompleted,
        responseInProgress,
        speechActive: Boolean(speechStartTime),
        waitingForTranscription,
        transcriptWaitedMs: waitedMs,
        transcriptWaitCeilingMs: TRANSCRIPT_WAIT_CEILING_MS,
        isDeadAirRecovery,
        deadAirRecoveries,
        maxDeadAirRecoveries: MAX_DEAD_AIR_RECOVERIES,
      });
      if (decision.action === 'skip') return;
      if (decision.action === 'hold') {
        // The caller's answer is still being transcribed: re-asking now would
        // collide with it. Wait for it, up to the ceiling.
        console.log(`⏳ WATCHDOG: transcript still pending ${waitedMs}ms after speech end - holding the ${reason} recovery for up to ${decision.holdMs}ms more`);
        stateMachine.intakeLog('state_event', { event: 'watchdog_hold', reason, waited_ms: waitedMs, hold_ms: decision.holdMs });
        armWatchdog(decision.holdMs, reason, isDeadAirRecovery);
        return;
      }
      if (decision.transcriptAbandoned) {
        console.error(`⚠️ WATCHDOG: no transcript ${waitedMs}ms after speech end (ceiling ${TRANSCRIPT_WAIT_CEILING_MS}ms) - giving up on it`);
        stateMachine.intakeLog('state_event', { event: 'transcript_abandoned', waited_ms: waitedMs });
        waitingForTranscription = false;
      }
      if (decision.action === 'offer_transfer') {
        console.error(`🚨 WATCHDOG: dead-air recovery cap (${MAX_DEAD_AIR_RECOVERIES}) reached - offering live agent`);
        offerTransferForCommunicationIssue('dead_air_recoveries_exceeded');
        return;
      }
      if (isDeadAirRecovery) deadAirRecoveries++;
      console.error(`⚠️ WATCHDOG: No response within ${delayMs}ms after ${reason} - sending fallback`);
      stateMachine.intakeLog('state_event', { event: 'watchdog_fallback', reason, delay_ms: delayMs });
      const fallback = stateMachine.getNextPrompt();
      if (fallback && openaiWs?.readyState === WebSocket.OPEN) {
        sendStatePrompt(fallback);
        // Only in flight if sendStatePrompt actually sent it (it skips when a
        // response is in progress or the call is completed).
        recoveryPromptInFlight = responseInProgress && currentPromptText === fallback;
      }
    }, delayMs);
  }

  function markResponseCancelled(responseId, reason) {
    if (!responseId) {
      return false;
    }
    if (cancelledResponseIds.has(responseId)) {
      return true;
    }
    cancelledResponseIds.add(responseId);
    console.log(`🚫 RESPONSE_CANCELLED_TRACKED response_id=${responseId} reason=${reason}`);
    return true;
  }

  function mergePendingTranscript(existingTranscript, incomingTranscript) {
    const existing = String(existingTranscript || "").trim();
    const incoming = String(incomingTranscript || "").trim();
    if (!existing) return incoming;
    if (!incoming) return existing;
    if (existing === incoming) return existing;
    if (existing.includes(incoming)) return existing;
    if (incoming.includes(existing)) return incoming;
    return (incoming.length > existing.length)
      ? `${incoming} ${existing}`
      : `${existing} ${incoming}`;
  }

  function queuePendingUserInput(transcript, reason) {
    pendingUserInput = mergePendingTranscript(pendingUserInput, transcript);
    pendingUserInputMeta = { queuedAtMs: Date.now(), reason: reason || "unspecified" };
  }

  function dequeuePendingUserInput() {
    const input = pendingUserInput;
    pendingUserInput = null;
    pendingUserInputMeta = { queuedAtMs: 0, reason: null };
    return input;
  }

  function clearPendingUserInput(reason) {
    if (!pendingUserInput) return;
    console.log(`🗑️ Clearing queued input (${reason}): "${pendingUserInput.substring(0, 40)}..."`);
    pendingUserInput = null;
    pendingUserInputMeta = { queuedAtMs: 0, reason: null };
  }

  function hasActiveAssistantOutput() {
    return Boolean(currentResponseId) || responseInProgress || tts_active || playBuffer.length > 0;
  }

  function isLowSignalTranscript(text) {
    const cleaned = String(text || '')
      .toLowerCase()
      .replace(/[^\w\s']/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return true;
    const lowSignalPatterns = [
      /^(thank you|thanks|thankyou|ok|okay|yeah|yep|yup|hi|hello|bye|goodbye)$/,
      /^(uh|um|hmm|mm+|right|sure|alright|all right)$/
    ];
    if (lowSignalPatterns.some((p) => p.test(cleaned))) return true;
    const wordCount = cleaned.split(' ').filter(Boolean).length;
    return wordCount <= 2 && cleaned.length < 14;
  }

  function shouldIgnoreEarlyTranscript(transcript, currentState, sinceGreetingMs) {
    if (![STATES.GREETING, STATES.INTENT].includes(currentState)) return false;
    const hasIntentSignal = Boolean(classifyIntent(String(transcript || '').toLowerCase()));
    if (hasIntentSignal) return false;
    const likelyEchoWindow = sinceGreetingMs < (GREETING_GUARD_MS + 3000);
    const veryShortDetectedSpeech = lastSpeechDurationMs > 0 && lastSpeechDurationMs < 1700;
    return isLowSignalTranscript(transcript) && (likelyEchoWindow || veryShortDetectedSpeech);
  }

  function clearAudioBuffer(reason, responseId = null, logAsError = false) {
    const hadBytes = playBuffer.length;
    const logLine = `🧹 AUDIO_BUFFER_CLEARED reason=${reason} response_id=${responseId || "unknown"} hadBytes=${hadBytes}`;
    if (logAsError && hadBytes > 0) {
      console.error(logLine);
    } else {
      console.log(logLine);
    }
    playBuffer = Buffer.alloc(0);
  }

  function stopTwilioPlaybackImmediate(reason, responseId = null) {
    if (!streamSid) {
      console.warn(`⚠️ TWILIO_PLAYBACK_STOP_SKIPPED reason=${reason} response_id=${responseId || "unknown"} streamSid=missing`);
      return;
    }
    if (twilioWs?.readyState !== WebSocket.OPEN) {
      console.warn(`⚠️ TWILIO_PLAYBACK_STOP_SKIPPED reason=${reason} response_id=${responseId || "unknown"} twilioState=${twilioWs?.readyState}`);
      return;
    }
    try {
      twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
      if (reason !== "response_created") {
        console.log(`⏹️ TWILIO_PLAYBACK_STOPPED reason=${reason} response_id=${responseId || "unknown"} streamSid=${streamSid}`);
      }
    } catch (err) {
      console.error(`❌ TWILIO_PLAYBACK_STOP_FAILED reason=${reason} response_id=${responseId || "unknown"} error=${err.message}`);
    }
  }

  function cancelResponseAudio(reason, responseId = currentResponseId, options = {}) {
    const { sendCancelToOpenAI = true, stopTwilioPlayback = true } = options;

    markResponseCancelled(responseId, reason);

    if (sendCancelToOpenAI) {
      if (openaiWs?.readyState === WebSocket.OPEN && responseId) {
        try {
          openaiWs.send(JSON.stringify({
            type: "response.cancel",
            response_id: responseId
          }));
          console.log(`🛑 OpenAI response.cancel sent response_id=${responseId} reason=${reason}`);
        } catch (err) {
          console.error(`❌ OpenAI response.cancel failed response_id=${responseId} reason=${reason} error=${err.message}`);
        }
      } else if (!responseId) {
        console.log(`ℹ️ Skipping response.cancel (no active response_id, reason=${reason})`);
      }
    }

    clearAudioBuffer(reason, responseId);
    if (stopTwilioPlayback) {
      stopTwilioPlaybackImmediate(reason, responseId);
    }
    responseInProgress = false;
    tts_active = false;
    audioStreamingStarted = false;
  }

  function scheduleEndingDisconnect(reason, delayMs = GOODBYE_BUFFER_MS) {
    if (endingDisconnectTimer) return; // idempotent
    endingDisconnectTimer = setTimeout(() => {
      endingDisconnectTimer = null;
      if (closingFailsafeTimer) { clearTimeout(closingFailsafeTimer); closingFailsafeTimer = null; }
      console.log(`📞 Disconnecting call (${reason})`);
      stateMachine.intakeLog('state_event', { event: 'hangup_executed', reason });
      if (twilioWs && twilioWs.readyState === WebSocket.OPEN) {
        twilioWs.close(1000, 'Call completed');
      }
    }, delayMs);
  }

  // ============================================================================
  // SILENCE RECOVERY (for when INCOMPLETE responses leave system stuck)
  // ============================================================================
  let silenceRecoveryTimer = null;
  // Re-ask a question once when the caller has said nothing for this long
  // after Ava finished speaking it. Armed by the audio pump the moment the
  // last frame of a prompt goes out (startSilenceRecoveryTimer). Before Nov
  // 4 2026 the timer existed but nothing armed it, so a missed question sat
  // in silence until the 20 s keep-alive noticed (review ticket 46: 31 s).
  const SILENCE_RECOVERY_MS = 12000;
  let silenceRepromptedFor = null; // currentPromptText already re-asked once
  // The recap ("Let me read that back...") was interrupted by the caller
  // before it had played out. A bare "yes" to a recap the caller never
  // heard is not a confirmation: the state machine reads it back again,
  // once (review ticket 57, Nov 5 2026: the caller said "Yes, that's all
  // correct" one second into the recap and Ava closed on it).
  let recapCutShort = false;
  let recapReplays = 0;
  
  // ============================================================================
  // CONFIRMATION RECOVERY (for when user doesn't respond to yes/no questions)
  // ============================================================================
  let confirmationRecoveryTimer = null;  // Timer for yes/no confirmation prompts
  const CONFIRMATION_RECOVERY_MS = 12000; // 12 seconds - shorter than general recovery
  
  // Global silence monitor - never leave caller in silence
  let globalSilenceMonitor = null;
  let lastAudioPlaybackTime = Date.now();
  const GLOBAL_SILENCE_TIMEOUT_MS = 45000;  // 45 seconds of total silence before considering stuck
  
  // ============================================================================
  // AUDIO PACING - Send audio to Twilio at correct rate
  // ============================================================================
  function pumpFrames() {
    const FRAME_SIZE = 160;  // 20ms of 8kHz audio
    const FRAME_INTERVAL = 20;
    const SILENCE_FRAME = Buffer.alloc(FRAME_SIZE, 0xFF);  // μ-law silence
    
    // Prevent multiple timers
    if (paceTimer) {
      clearInterval(paceTimer);
    }
    
    paceTimer = setInterval(() => {
      if (!streamSid) {
        return; // No stream yet
      }
      if (twilioWs.readyState !== WebSocket.OPEN) {
        // Twilio disconnected - log this so we know audio stopped
        if (playBuffer.length > 0) {
          console.error(`⚠️ Twilio WebSocket closed while ${(playBuffer.length/8000).toFixed(1)}s of audio still in buffer!`);
          clearAudioBuffer("twilio_ws_closed");
        }
        return;
      }
      
      let frame;
      let bytesConsumedFromBuffer = 0;
      if (playBuffer.length >= FRAME_SIZE) {
        // Send audio from buffer
        frame = playBuffer.slice(0, FRAME_SIZE);
        playBuffer = playBuffer.slice(FRAME_SIZE);
        bytesConsumedFromBuffer = FRAME_SIZE;
      } else if (playBuffer.length > 0) {
        // Send partial frame padded with silence
        bytesConsumedFromBuffer = playBuffer.length;
        frame = Buffer.concat([
          playBuffer,
          SILENCE_FRAME.slice(0, FRAME_SIZE - playBuffer.length)
        ]);
        playBuffer = Buffer.alloc(0);
      } else {
        // Send silence frame
        frame = SILENCE_FRAME;
      }
      
      try {
        twilioWs.send(JSON.stringify({
          event: "media",
          streamSid,
          media: { payload: frame.toString("base64") }
        }));
        // Copied: `frame` is a slice of the play buffer, which would otherwise
        // be kept alive for the whole call.
        if (callRecorder && recordingStartedAt) callRecorder.add('ava', Date.now() - recordingStartedAt, Buffer.from(frame));
        // Update last audio playback time when we actually send audio to Twilio
        // Only update if this is not a silence frame (silence frames are 0xFF)
        if (frame[0] !== 0xFF || frame.some(b => b !== 0xFF)) {
          lastAudioPlaybackTime = Date.now();
          audioFramesSent++;
          playedAudioBytesSent += bytesConsumedFromBuffer;
          // Log every 2 seconds (100 frames) to show progress
          if (VERBOSE_DEBUG && audioFramesSent % 100 === 0) {
            console.log(`🔊 Audio progress: ${(audioFramesSent * 0.02).toFixed(1)}s sent, ${(playBuffer.length/8000).toFixed(1)}s remaining`);
          }
          // The last frame of a finished prompt just went out: from here the
          // caller is expected to answer. Re-ask once if nothing comes.
          if (bytesConsumedFromBuffer > 0 && playBuffer.length === 0 && audioDoneReceived) {
            if (stateMachine.getState() === STATES.CONFIRMATION) recapCutShort = false; // the recap played out
            startSilenceRecoveryTimer();
          }
        }
        
        // Goodbye fully played out: hang up after the short buffer. Checked
        // on its own because response.done has usually already reset
        // responseInProgress by the time the buffer drains, so the branch
        // below never saw it and the call only ended at the 15 s fail-safe.
        if (goodbyeCompletedWaitingForBuffer && playBuffer.length === 0) {
          goodbyeCompletedWaitingForBuffer = false;
          stateMachine.intakeLog('state_event', { event: 'goodbye_buffer_emptied', hangup_in_ms: endingDisconnectDelayMs });
          console.log(`📞 Goodbye buffer emptied - disconnecting in ${endingDisconnectDelayMs}ms`);
          scheduleEndingDisconnect('goodbye_buffer_emptied', endingDisconnectDelayMs);
        }

        // If buffer just emptied and we're waiting for it to finish (audioDoneReceived=true but responseInProgress=true),
        // reset responseInProgress and tts_active now that all audio has been sent
        if (playBuffer.length === 0 && audioDoneReceived && responseInProgress) {
          console.log(`✅ Audio buffer emptied - TTS complete, allowing next state`);
          responseInProgress = false;
          tts_active = false;
          audioStreamingStarted = false;
          // Hangup only after final TTS finishes playing + fixed buffer (no cut-off mid-sentence)
          if (goodbyeCompletedWaitingForBuffer) {
            goodbyeCompletedWaitingForBuffer = false;
            stateMachine.intakeLog('state_event', { event: 'goodbye_buffer_emptied', hangup_in_ms: endingDisconnectDelayMs });
            console.log(`📞 Goodbye buffer emptied - disconnecting in ${endingDisconnectDelayMs}ms`);
            scheduleEndingDisconnect('goodbye_buffer_emptied', endingDisconnectDelayMs);
          }
          // Process any pending input that was queued (not once call is completed)
          if (pendingUserInput && !_callCompleted) {
            console.log(`📤 Processing queued input after buffer emptied: "${pendingUserInput.substring(0, 50)}..."`);
            const input = dequeuePendingUserInput();
            setTimeout(() => processUserInput(input), 0);
          } else if (pendingUserInput && _callCompleted) {
            clearPendingUserInput("call_completed");
          }
        }
      } catch (err) {
        console.error("❌ Error sending audio frame to Twilio:", err.message);
      }
    }, FRAME_INTERVAL);
    
    if (VERBOSE_DEBUG) console.log("🎵 Audio pump started - will send frames every 20ms");
  }
  
  // ============================================================================
  // CONNECT TO OPENAI REALTIME API
  // ============================================================================
  let openaiConnectionAttempts = 0;
  const MAX_OPENAI_RETRIES = 3;

  // Hoisted outside connectToOpenAI so it is accessible from handleOpenAIEvent (voice fallback)
  function configureSession(voice) {
    if (voiceInitialized) {
      console.log("⚠️ Voice already initialized, skipping reconfiguration");
      return;
    }

    console.log(`🎙️ Using OpenAI Realtime voice: ${voice}${voice === OPENAI_VOICE_FALLBACK ? ' (fallback)' : ''}`);

    // GA Realtime API session schema (post May 12, 2026 sunset of beta):
    // - session.type: "realtime"
    // - audio.input/output.format are objects with a `type` like "audio/pcmu"
    // - turn_detection nested under audio.input
    // - output_modalities replaces top-level modalities; max_output_tokens replaces max_response_output_tokens
    const sessionConfig = {
      type: "session.update",
      session: {
        type: "realtime",
        model: "gpt-realtime",
        output_modalities: ["audio"],
        instructions: SYSTEM_PROMPT,
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            transcription: {
              // gpt-4o-mini-transcribe hallucinates far less than whisper-1
              // on near-silent audio (phantom "Thank you." transcripts)
              model: "gpt-4o-mini-transcribe"
            },
            turn_detection: {
              type: "server_vad",
              threshold: VAD_CONFIG.threshold,
              prefix_padding_ms: VAD_CONFIG.prefix_padding_ms,
              silence_duration_ms: VAD_CONFIG.silence_duration_ms,
              create_response: true,
              interrupt_response: true
            }
          },
          output: {
            format: { type: "audio/pcmu" },
            voice: voice
          }
        },
        max_output_tokens: 1000
      }
    };

    openaiWs.send(JSON.stringify(sessionConfig));
    console.log(`⚙️ Session VAD configured: threshold=${VAD_CONFIG.threshold}, silence=${VAD_CONFIG.silence_duration_ms}ms`);
  }

  function connectToOpenAI() {
    openaiConnectionAttempts++;
    console.log(`🔌 Connecting to OpenAI Realtime (attempt ${openaiConnectionAttempts}/${MAX_OPENAI_RETRIES})...`);
    
    openaiWs = new WebSocket(OPENAI_REALTIME_URL, {
      headers: {
        "Authorization": `Bearer ${OPENAI_API_KEY}`
      }
    });
    
    openaiWs.on("open", () => {
      console.log("✅ Connected to OpenAI Realtime");
      console.log(`🔌 OPENAI_STREAM_OPENED (new WebSocket connection)`);
      openaiConnectionAttempts = 0;  // Reset on success
      
      // Configure session with selected voice (set once, no changes mid-call)
      configureSession(callVoice);
    });
    
    openaiWs.on("message", (data) => {
      try {
        const event = JSON.parse(data.toString());
        handleOpenAIEvent(event);
      } catch (err) {
        console.error("❌ Error parsing OpenAI message:", err);
      }
    });
    
    openaiWs.on("close", (code, reason) => {
      console.log(`🔌 OpenAI disconnected (code: ${code}, reason: ${reason || 'none'})`);
    });
    
    openaiWs.on("error", (err) => {
      console.error("❌ OpenAI WebSocket error:", err.message);
      
      // Retry connection on error
      if (openaiConnectionAttempts < MAX_OPENAI_RETRIES && twilioWs?.readyState === WebSocket.OPEN) {
        const retryDelay = openaiConnectionAttempts * 1000;  // 1s, 2s, 3s
        console.log(`🔄 Retrying OpenAI connection in ${retryDelay}ms...`);
        setTimeout(() => {
          if (twilioWs?.readyState === WebSocket.OPEN) {
            connectToOpenAI();
          }
        }, retryDelay);
      } else if (openaiConnectionAttempts >= MAX_OPENAI_RETRIES) {
        console.error(`❌ Failed to connect to OpenAI after ${MAX_OPENAI_RETRIES} attempts`);
      }
    });
    
    // Keep-alive ping every 20 seconds
    keepAliveTimer = setInterval(() => {
      if (openaiWs?.readyState === WebSocket.OPEN) {
        const elapsed = Date.now() - lastActivityTime;
        if (VERBOSE_DEBUG) console.log(`💓 Keep-alive (last activity: ${elapsed}ms ago, state: ${stateMachine.getState()}, audio packets: ${audioPacketsForwarded})`);
        
        if (elapsed > 20000) {
          // CRITICAL: Do NOT trigger recovery during critical states
          // The user needs time to listen to prompts and respond
          const state = stateMachine.getState();
          if (state === STATES.CONFIRMATION || state === STATES.CLOSE || state === STATES.ENDED || 
              state === STATES.SAFETY_CHECK || state === STATES.GREETING || state === STATES.INTENT) {
            if (VERBOSE_DEBUG) console.log(`⏸️ Keep-alive: Waiting patiently in ${state} state (${elapsed}ms)`);
          } else {
            console.log(`⚠️ No OpenAI activity for ${elapsed}ms in ${state} state`);
            // If we've been waiting too long and no response is in progress, send recovery prompt
            // Reduced from 30s to 20s for faster recovery
            if (!responseInProgress && elapsed > 20000) {
              console.log(`🔄 Recovery: System went nonverbal, sending next prompt`);
              sendNextPromptIfNeeded();
            }
          }
          // Try to send a ping to keep connection alive
          try {
            openaiWs.ping();
          } catch (e) {
            console.error(`❌ Keep-alive ping failed: ${e.message}`);
          }
        } else {
          // Normal keep-alive ping
          try {
            openaiWs.ping();
          } catch (e) {
            console.error(`❌ Keep-alive ping failed: ${e.message}`);
          }
        }
      } else {
        console.warn(`⚠️ Keep-alive: OpenAI WS not open (state: ${openaiWs?.readyState})`);
      }
    }, 10000);  // Reduced from 20s to 10s for faster recovery
  }
  
  // ============================================================================
  // HANDLE OPENAI EVENTS
  // ============================================================================
  // transcriptMatchesExpected (on-script check) lives in utils/transcript-filters.js

  // Response the transcript.done guard rejected as off-script. response.done
  // for it must not count as "prompt delivered" (recap/anything-else flags).
  let offScriptResponseId = null;

  function handleOpenAIEvent(event) {
    lastActivityTime = Date.now();
    
    switch (event.type) {
      case "session.created":
        console.log(`🎯 Session created: ${event.session?.id}`);
        break;
        
      case "session.updated":
        console.log("✅ Session configured");
        voiceInitialized = true;  // Voice is now locked for this call
        // Send greeting ONLY if stream is ready and we haven't sent it yet
        if (streamSid && twilioWs.readyState === WebSocket.OPEN && !greetingSent) {
          console.log("✅ Session configured and stream ready - sending greeting");
          sendGreeting();
        } else if (!streamSid) {
          console.log("⏳ Session configured, waiting for stream to start...");
          // Will send greeting when stream starts (in "start" event handler)
        } else if (greetingSent) {
          console.log("✅ Session updated (greeting already sent)");
        }
        break;
        
      case "response.created":
        const nextResponseId = event.response?.id || null;
        if (suppressAutoResponseWhileTranscribing && !_callCompleted) {
          cancelResponseAudio("waiting_for_transcription", nextResponseId, {
            sendCancelToOpenAI: true,
            stopTwilioPlayback: true
          });
          console.log(`⏭️ Suppressed auto-response while waiting for transcript (id: ${nextResponseId || "unknown"})`);
          break;
        }
        if (recoveryCutPending) {
          // The watchdog re-ask, created after the caller already answered it.
          const held = clearRecoveryCutHold();
          console.log(`✂️ Watchdog re-ask created after its answer landed - cancelling it (id: ${nextResponseId || "unknown"}) and answering`);
          clearAudioCompletionTimeout();
          cutRecoveryPrompt(nextResponseId, 'created_after_answer');
          processUserInput(held);
          break;
        }
        clearWatchdog();
        const staleBytes = playBuffer.length;
        const previousResponseId = currentResponseId;
        // Reject model response when we ignored an early transcript (greeting guard) so we don't play e.g. "What's wrong with your generator?"
        if (rejectNextResponseDueToGreetingGuard && stateMachine.getState() === STATES.GREETING) {
          rejectNextResponseDueToGreetingGuard = false;
          if (nextResponseId) {
            markResponseCancelled(nextResponseId, "greeting_guard_rejected");
            if (openaiWs?.readyState === WebSocket.OPEN) {
              cancelResponseAudio("greeting_guard_rejected", nextResponseId, { sendCancelToOpenAI: true, stopTwilioPlayback: true });
            }
          }
          console.log(`⏭️ Rejected response (id: ${nextResponseId}) - was for ignored greeting-period transcript`);
          break;
        }
        if (previousResponseId && previousResponseId !== nextResponseId) {
          markResponseCancelled(previousResponseId, "superseded_by_new_response");
        }
        if (staleBytes > 0) {
          console.error(`🚨 RESPONSE_CREATED_WITH_STALE_AUDIO response_id=${nextResponseId || "unknown"} staleBytes=${staleBytes}`);
        }
        clearAudioBuffer("response_created", nextResponseId, staleBytes > 0);
        stopTwilioPlaybackImmediate("response_created", nextResponseId);
        currentResponseId = nextResponseId;
        if (currentResponseId) {
          cancelledResponseIds.delete(currentResponseId);
        }
        console.log(`🚀 Response started (id: ${currentResponseId})`);
        console.log(`🆕 NEW_RESPONSE_STREAM_BEGAN response_id=${currentResponseId} staleBytesBeforeClear=${staleBytes}`);
        responseInProgress = true;
        tts_active = true;  // No state change until TTS completes (buffer emptied)
        audioStreamingStarted = false;
        totalAudioBytesSent = 0;  // Reset for new response
        playedAudioBytesSent = 0;  // Reset played-audio counter
        audioFramesSent = 0;  // Reset frame counter
        lastAudioDeltaTime = Date.now();  // Reset audio delta tracking
        audioDoneReceived = false;  // Reset audio done flag
        actualTranscript = null;  // Reset transcript for new response
        
        // Cancel backchannel timer - real response is coming
        backchannel.cancel();
        
        // Clear silence recovery timer - we're responding
        clearSilenceRecoveryTimer();
        
        // Clear confirmation recovery timer - new response starting
        clearConfirmationRecoveryTimer();
        
        // Start timeout to detect if audio stops mid-sentence
        clearAudioCompletionTimeout();
        audioCompletionTimeout = setTimeout(() => {
          checkForTTSFailure();
        }, TTS_FAILURE_TIMEOUT_MS);
        break;
        
      case "response.output_audio.delta":
        if (event.delta) {
          const audioData = Buffer.from(event.delta, "base64");
          const deltaResponseId = event.response_id ?? event.response?.id ?? null;
          console.log(`🔊 AUDIO_DELTA response_id=${deltaResponseId || "missing"} currentResponseId=${currentResponseId || "none"} bytes=${audioData.length}`);

          if (!deltaResponseId) {
            console.error(`⛔ AUDIO_DELTA_DROPPED reason=missing_response_id currentResponseId=${currentResponseId || "none"} bytes=${audioData.length}`);
            break;
          }
          if (deltaResponseId !== currentResponseId) {
            console.error(`⛔ AUDIO_DELTA_DROPPED reason=mismatched_response_id response_id=${deltaResponseId} currentResponseId=${currentResponseId || "none"} bytes=${audioData.length}`);
            break;
          }
          if (cancelledResponseIds.has(deltaResponseId)) {
            console.error(`⛔ AUDIO_DELTA_DROPPED reason=cancelled_response_id response_id=${deltaResponseId} currentResponseId=${currentResponseId || "none"} bytes=${audioData.length}`);
            break;
          }

          // Stop backchannel if it was playing
          if (backchannel.isPlaying()) {
            backchannel.stop();
            clearAudioBuffer("backchannel_stop", deltaResponseId);
          }
          
          audioStreamingStarted = true;
          playBuffer = Buffer.concat([playBuffer, audioData]);
          totalAudioBytesSent += audioData.length;  // Track total
          lastAudioDeltaTime = Date.now();  // Update last audio delta time
          lastAudioPlaybackTime = Date.now();  // Update global silence monitor
          
          // Reset timeout since we're receiving audio
          clearAudioCompletionTimeout();
          if (responseInProgress && !audioDoneReceived) {
            // Restart timeout - if audio stops for TTS_FAILURE_TIMEOUT_MS, consider it failed
            audioCompletionTimeout = setTimeout(() => {
              checkForTTSFailure();
            }, TTS_FAILURE_TIMEOUT_MS);
          }
          
          // Reset global silence monitor
          resetGlobalSilenceMonitor();
        }
        break;
        
      case "response.output_audio.done":
        audioDoneReceived = true;
        const audioSeconds = (playBuffer.length / 8000).toFixed(1);
        console.log(`🔊 Audio complete (buffer: ${playBuffer.length} bytes = ~${audioSeconds}s to play)`);
        
        // LOGGING: Track if this was a spelling prompt
        if (expectedTranscript && /\b([A-Z]\s){2,}[A-Z]\.?\b/.test(expectedTranscript)) {
          console.log(`🔤 TTS SPELLING AUDIO DONE: ${audioSeconds}s of audio generated for spelled content`);
        }
        
        // Keep responseInProgress true until response.done
        // This prevents new responses from starting while audio is still in buffer
        
        // Clear timeout since audio is done
        clearAudioCompletionTimeout();
        break;
        
      case "response.output_audio_transcript.done":
        if (supersededRecoveryResponseId && event.response_id === supersededRecoveryResponseId) {
          console.log(`⏭️ Ignoring transcript of the cut-off watchdog re-ask: "${String(event.transcript || '').substring(0, 40)}"`);
          break;
        }
        if (event.transcript) {
          actualTranscript = event.transcript;  // Store transcript for completeness checking
          // CRITICAL: Check for off-script hallucination
          // If we have an expected transcript, check if actual is wildly different
          if (expectedTranscript && actualTranscript) {
            const normalizedExpected = expectedTranscript.toLowerCase().trim();
            const normalizedActual = actualTranscript.toLowerCase().trim();
            const isValidPrefix = normalizedExpected.startsWith(normalizedActual);

            const currentState = stateMachine.getState();
            // The guard runs in CONFIRMATION and CLOSE too. It used to be
            // skipped there (the recap is assembled from caller data), but
            // the match is word-overlap against the prompt actually sent, so
            // a read-back of the recap passes while a different line fails.
            // Observed Nov 3 2026 (Neon call 2593): the model answered the
            // caller's earlier "Yes, that's all correct." with "Is there
            // anything else I can help with today?" instead of the recap, the
            // server accepted it, and the call never closed. Only the goodbye
            // (ENDED) is exempt: whatever is said there, we hang up.
            const skipHallucinationCheck = currentState === STATES.ENDED || _callCompleted;
            if (!skipHallucinationCheck && audioDoneReceived && !isValidPrefix && !transcriptMatchesExpected(expectedTranscript, actualTranscript) && actualTranscript.length > 20) {
              // Less than 30% match on key words - likely hallucination (fabricated line). Do NOT treat as spoken.
              console.log(`📜 AI said (rejected - not script): "${event.transcript}"`);
              offScriptResponseId = currentResponseId;
              // Track hallucination count for this prompt
              if (lastHallucinationPrompt === expectedTranscript) {
                hallucinationCount++;
              } else {
                hallucinationCount = 1;
                lastHallucinationPrompt = expectedTranscript;
              }
              
              console.error(`🚨 HALLUCINATION DETECTED (#${hallucinationCount}/${MAX_HALLUCINATION_RETRIES}) - clearing buffer!`);
              console.error(`   Expected: "${expectedTranscript.substring(0, 80)}..."`);
              console.error(`   Got: "${actualTranscript.substring(0, 80)}..."`);
              console.error(`   Reason: transcript did not match expected scripted prompt`);
              
              // CRITICAL: Cancel and clear all audio for this response
              const rejectedResponseId = currentResponseId;
              cancelResponseAudio("hallucination_rejected", rejectedResponseId, {
                sendCancelToOpenAI: true,
                stopTwilioPlayback: true
              });
              
              // Check if we've exceeded max retries
              if (hallucinationCount >= MAX_HALLUCINATION_RETRIES) {
                console.error(`🛑 Max hallucination retries reached - forcing state progression`);
                // Reset counters
                hallucinationCount = 0;
                lastHallucinationPrompt = null;
                
                // Force state progression based on current state
                setTimeout(() => {
                  if (_callCompleted) return;
                  if (openaiWs?.readyState === WebSocket.OPEN && twilioWs?.readyState === WebSocket.OPEN) {
                    const currentState = stateMachine.getState();
                    console.log(`🔄 Forcing state transition from ${currentState} due to persistent hallucination`);
                    
                    // CONFIRMATION: skip recap, go to CLOSE (anything_else)
                    if (currentState === STATES.CONFIRMATION) {
                      stateMachine.transitionTo(STATES.CLOSE);
                      sendStatePrompt(CLOSE.anything_else);
                    }
                    // CLOSE: skip to ENDED (goodbye)
                    else if (currentState === STATES.CLOSE) {
                      stateMachine.transitionTo(STATES.ENDED);
                      const goodbyePrompt = CLOSE.goodbye;
                      sendStatePrompt(goodbyePrompt);
                      _callCompleted = true;
                      if (closingFailsafeTimer) clearTimeout(closingFailsafeTimer);
                      closingFailsafeTimer = setTimeout(() => {
                        closingFailsafeTimer = null;
                        if (twilioWs && twilioWs.readyState === WebSocket.OPEN) {
                          console.log(`📞 Closing fail-safe: forcing hangup after ${CLOSING_FAILSAFE_MS}ms`);
                          twilioWs.close(1000, 'Call completed');
                        }
                      }, CLOSING_FAILSAFE_MS);
                    }
                    // Other states: move on with next prompt
                    else {
                      const nextPrompt = stateMachine.getNextPrompt();
                      sendStatePrompt("I'm sorry, let me continue. " + (nextPrompt || "Is there anything else I can help with?"));
                    }
                  }
                }, 300);
                return;  // Don't try to resend the same prompt
              }
              
              // Store the prompt to resend (before it gets cleared)
              const promptToResend = expectedTranscript;
              
              // Resend the correct prompt after a brief delay
              // But only if user isn't currently speaking (they might be answering what they thought they heard)
              setTimeout(() => {
                if (promptToResend && openaiWs?.readyState === WebSocket.OPEN && twilioWs?.readyState === WebSocket.OPEN) {
                  if (speechStartTime !== null) {
                    console.log(`⏳ User speaking - waiting to resend prompt after hallucination`);
                    // Wait for user to finish, then send the prompt
                    const waitForSilence = setInterval(() => {
                      if (speechStartTime === null && openaiWs?.readyState === WebSocket.OPEN && twilioWs?.readyState === WebSocket.OPEN) {
                        clearInterval(waitForSilence);
                        console.log(`🔄 User stopped - resending correct prompt: "${promptToResend.substring(0, 50)}..."`);
                        sendStatePrompt(promptToResend);
                      }
                    }, 200);
                    // Timeout after 5s - don't wait forever
                    setTimeout(() => clearInterval(waitForSilence), 5000);
                  } else {
                    console.log(`🔄 Resending correct prompt after hallucination: "${promptToResend.substring(0, 50)}..."`);
                    sendStatePrompt(promptToResend);
                  }
                } else {
                  console.error(`❌ Cannot resend - OpenAI: ${openaiWs?.readyState}, Twilio: ${twilioWs?.readyState}, prompt: ${!!promptToResend}`);
                }
              }, 300);  // Brief delay to ensure cleanup
            } else {
              // Transcript matches or is acceptable - this is what was actually spoken
              console.log(`📜 AI generated transcript: "${event.transcript}"`);
              transcriptRecorder.add('ava', event.transcript);
              if (hallucinationCount > 0) {
                console.log(`✅ Response matched expected - resetting hallucination counter`);
                hallucinationCount = 0;
                lastHallucinationPrompt = null;
              }
            }
          } else {
            // No expected transcript to compare - log as spoken
            console.log(`📜 AI generated transcript: "${event.transcript}"`);
            transcriptRecorder.add('ava', event.transcript);
          }
        } else {
          console.log(`⚠️ No transcript in audio_transcript.done event`);
        }
        break;
        
      case "response.done":
        // The watchdog re-ask that a transcript cut off: its done arrives after
        // the answer's prompt has already been sent, so it must not reset the
        // in-progress flags, null the new prompt's expected transcript, or
        // arm another recovery.
        if (supersededRecoveryResponseId && event.response?.id === supersededRecoveryResponseId) {
          console.log(`⏭️ Ignoring response.done (${event.response?.status}) for the cut-off watchdog re-ask ${supersededRecoveryResponseId}`);
          supersededRecoveryResponseId = null;
          break;
        }
        recoveryPromptInFlight = false;

        // Clear timeout since response is done
        clearAudioCompletionTimeout();

        const status = event.response?.status;
        const currentState = stateMachine.getState();
        
        // CRITICAL: Save expectedTranscript early for confirmation check later
        // This must be done before any code path nullifies it
        const completedPrompt = expectedTranscript;

        // Detect a completed response whose transcript is clearly NOT the
        // scripted prompt — a hallucination that slipped past the
        // transcript.done guard (that guard is gated on audioDoneReceived,
        // which isn't always set). The caller never heard the question.
        // Computed here because branches below null the tracking vars.
        const scriptedPromptUndelivered = Boolean(
          completedPrompt && actualTranscript &&
          actualTranscript.trim().length > 0 &&
          !completedPrompt.toLowerCase().trim().startsWith(actualTranscript.toLowerCase().trim()) &&
          !transcriptMatchesExpected(completedPrompt, actualTranscript) &&
          currentState !== STATES.ENDED
        );
        // The transcript.done guard already rejected this response and is
        // re-sending the prompt: not a delivered recap / anything-else.
        const wasRejected = Boolean(offScriptResponseId && event.response?.id === offScriptResponseId);
        if (wasRejected) offScriptResponseId = null;

        // Clear response ID when response is done
        if (event.response?.id === currentResponseId) {
          currentResponseId = null;
        }
        
        // Check if audio was cut off mid-sentence
        if (audioStreamingStarted && !audioDoneReceived && totalAudioBytesSent > 0) {
          const audioSeconds = totalAudioBytesSent / 8000;
          if (audioSeconds < 2) {  // Less than 2 seconds of audio - likely cut off
            console.error(`⚠️ Audio cut off mid-sentence: only ${audioSeconds.toFixed(2)}s received`);
            // This will be handled by the timeout check, but mark it as incomplete
            if (status !== "cancelled") {
              // Treat as incomplete to trigger retry logic
              console.log(`🔄 Treating as incomplete due to audio cutoff`);
            }
          }
        }
        
        if (status === "cancelled") {
          console.log(`⚠️ Response CANCELLED`);
          if (currentState === STATES.ENDED) {
            // Emergency/ending must always terminate call even if model response was cancelled.
            _callCompleted = true;
            responseInProgress = false;
            tts_active = false;
            audioStreamingStarted = false;
            stateMachine.updateData('_closeStateReached', true);
            stateMachine.intakeLog('state_event', { event: 'ended_response_cancelled' });
            scheduleEndingDisconnect('ended_cancelled_response', 1000);
          }
          // Don't send any new prompts - we cancelled for a reason
          // Either waiting for transcription, or user barged in
          // Reset tracking
          currentPromptText = null;
          expectedTranscript = null;
          actualTranscript = null;
        } else if (status === "incomplete") {
          console.log(`⚠️ Response INCOMPLETE`);
          
          // CRITICAL: During CONFIRMATION or CLOSE states, do NOT interrupt with recovery
          // The confirmation prompt must be delivered as uninterrupted as possible
          if (currentState === STATES.CONFIRMATION || currentState === STATES.CLOSE) {
            const audioSeconds = totalAudioBytesSent / 8000;
            console.log(`⏸️ User heard ${audioSeconds.toFixed(1)}s of audio in ${currentState} state - waiting for response without recovery`);
            // Mark that confirmation was attempted (for completion tracking)
            // NOTE: must go through updateData — getData() returns a copy
            if (currentState === STATES.CONFIRMATION && audioSeconds > 5) {
              // If we got 5+ seconds of confirmation audio, mark as delivered
              stateMachine.updateData('_confirmationDelivered', true);
            }
            // NO recovery timer - just wait for user to respond naturally
            responseInProgress = false;
            tts_active = false;
            audioStreamingStarted = false;
            return; // Don't start recovery timer
          }
          
          // ENDED: closing runs once. No retry - hang up after this response (complete or incomplete).
          if (currentState === STATES.ENDED) {
            _callCompleted = true;
            responseInProgress = false;
            tts_active = false;
            audioStreamingStarted = false;
            stateMachine.updateData('_closeStateReached', true);
            // Wait for buffer to empty then disconnect (idempotent, single run)
            goodbyeCompletedWaitingForBuffer = true;
            const bufferSeconds = playBuffer.length / 8000;
            if (bufferSeconds < 0.1) {
              console.log(`📞 Goodbye TTS done, buffer empty - disconnecting in ${endingDisconnectDelayMs}ms`);
              scheduleEndingDisconnect('ended_incomplete_buffer_empty', endingDisconnectDelayMs);
            } else {
              console.log(`📞 Goodbye TTS done - will disconnect after buffer empties (${bufferSeconds.toFixed(1)}s) + ${endingDisconnectDelayMs}ms`);
            }
            return;
          }
          
          if (!audioStreamingStarted || totalAudioBytesSent === 0) {
            // No audio was sent at all - check retry count
            let promptKey = currentPromptText || 'unknown';
            if (currentPromptText === SAFETY.check || (typeof currentPromptText === 'string' && currentPromptText.startsWith(CONFIRMATION.safety_retry))) {
              promptKey = SAFETY.check;
            }
            const retryCount = promptRetryCount[promptKey] || 0;
            const maxRetries = (promptKey === SAFETY.check) ? 1 : MAX_RETRIES_PER_PROMPT;
            
            if (retryCount >= maxRetries) {
              console.error(`🚨 NO AUDIO GENERATED ${retryCount + 1} TIMES - OFFERING LIVE AGENT TRANSFER`);
              responseInProgress = false;
              tts_active = false;
              currentPromptText = null;
              expectedTranscript = null;
              actualTranscript = null;
              offerTransferForCommunicationIssue('no_audio_retries_exceeded');
              return;
            }
            
            promptRetryCount[promptKey] = retryCount + 1;
            console.log(`🔄 No audio was sent - will retry prompt (attempt ${retryCount + 1}/${maxRetries})`);
            responseInProgress = false;
            tts_active = false;
            setTimeout(() => {
              let toSend = currentPromptText;
              if (promptKey === SAFETY.check && (promptRetryCount[SAFETY.check] || 0) === 1) {
                toSend = CONFIRMATION.safety_retry + ' ' + SAFETY.check;
              }
              if (toSend === GREETING.primary && stateMachine.getState() === STATES.GREETING) {
                sendGreetingRetry();
              } else if (toSend) {
                sendStatePrompt(toSend);
              } else {
                sendNextPromptIfNeeded();
              }
            }, 500);
          } else {
            // Audio was sent (user heard something)
            const audioSeconds = totalAudioBytesSent / 8000;
            
            // Check if transcript is actually complete despite INCOMPLETE status
            const transcriptComplete = actualTranscript && actualTranscript.trim().length > 0;
            const hasExpectedTranscript = expectedTranscript && expectedTranscript.trim().length > 0;
            const transcriptMatches = transcriptComplete && hasExpectedTranscript && 
              actualTranscript.trim().toLowerCase() === expectedTranscript.trim().toLowerCase();
            const substantialAudio = audioSeconds >= 5; // At least 5 seconds of audio
            
            // CRITICAL: Check if this is a SPELLING prompt (contains chunked letters like "V A N.")
            // Spelling prompts require stricter validation - transcript must contain the spelled letters
            const hasSpellingPrompt = expectedTranscript && /\b([A-Z]\s){2,}[A-Z]\.?\b/.test(expectedTranscript);
            let spellingComplete = true;  // Default to true for non-spelling prompts
            
            if (hasSpellingPrompt && transcriptComplete) {
              // Extract expected letters from the prompt (e.g., "V A N. C A U." -> "VANCAU")
              const expectedLetters = (expectedTranscript.match(/\b[A-Z]\b/g) || []).join('');
              const actualLetters = (actualTranscript.toUpperCase().match(/\b[A-Z]\b/g) || []).join('');
              
              // Check if actual transcript contains the full expected sequence
              // OR at minimum, contains the last 3 letters (for partial match)
              const lastThreeExpected = expectedLetters.slice(-3);
              spellingComplete = actualLetters.includes(expectedLetters) || 
                                 (actualLetters.length >= expectedLetters.length * 0.9 && actualLetters.includes(lastThreeExpected));
              
              console.log(`🔤 Spelling validation: expected="${expectedLetters}" (${expectedLetters.length} letters), actual="${actualLetters}" (${actualLetters.length} letters), complete=${spellingComplete}`);
              
              if (!spellingComplete) {
                console.log(`⚠️ Spelling prompt INCOMPLETE: transcript missing letters (expected last 3: "${lastThreeExpected}")`);
              }
            }
            
            // If transcript is complete and matches expected, or we got substantial audio with complete transcript,
            // treat as successful even if status is INCOMPLETE (OpenAI sometimes marks complete responses as incomplete)
            // BUT: If audioDoneReceived is false, the audio stream was cut off before completion - retry
            // Also check if audio is significantly shorter than expected for the transcript length
            // FOR SPELLING: Also require spellingComplete to be true
            const expectedAudioLength = actualTranscript ? actualTranscript.length * 0.1 : 0; // Rough estimate: ~100ms per character
            const audioTooShort = expectedAudioLength > 0 && audioSeconds < expectedAudioLength * 0.6; // Less than 60% of expected
            const audioWasCutOff = !audioDoneReceived && audioStreamingStarted; // Audio started but never got audio.done
            
            if (transcriptComplete && (transcriptMatches || substantialAudio) && !audioTooShort && !audioWasCutOff && spellingComplete) {
              const bufferSeconds = playBuffer.length / 8000;
              console.log(`✅ Response marked INCOMPLETE but transcript is complete (${actualTranscript.length} chars, ${audioSeconds.toFixed(1)}s audio, ${bufferSeconds.toFixed(1)}s in buffer) - treating as success`);
              
              // Reset retry count on successful completion
              // BUT keep currentPromptText for repeat detection (e.g., "Hello?" after greeting cuts off)
              if (currentPromptText) {
                let promptKey = currentPromptText;
                if (currentPromptText === SAFETY.check || (typeof currentPromptText === 'string' && currentPromptText.startsWith(CONFIRMATION.safety_retry))) {
                  promptKey = SAFETY.check;
                  delete promptRetryCount[SAFETY.check];
                } else {
                  delete promptRetryCount[currentPromptText];
                }
                // Don't clear currentPromptText - keep it for repeat detection
                // It will be cleared when we move to next state or get new prompt
                expectedTranscript = null;
                actualTranscript = null;
              }
              
              // CRITICAL: If there's still audio in the buffer, keep responseInProgress true
              // so the global silence monitor knows audio is still playing
              // Only reset when buffer is empty or nearly empty
              if (playBuffer.length > 3200) { // More than 400ms of audio remaining
                if (VERBOSE_DEBUG) console.log(`⏳ Keeping responseInProgress=true until buffer empties (${bufferSeconds.toFixed(1)}s remaining)`);
                // Don't reset responseInProgress yet - let audio finish playing
                // The response.done handler will reset it when buffer is empty
                // But mark that we've accepted this response
                audioDoneReceived = true; // Mark audio as done so we don't retry
              } else {
                // Buffer is nearly empty, safe to reset
                responseInProgress = false;
                tts_active = false;
                audioStreamingStarted = false;
              }
              
              // Update lastAudioPlaybackTime to account for remaining buffer time
              // This prevents global silence monitor from triggering while audio is still playing
              if (bufferSeconds > 0) {
                lastAudioPlaybackTime = Date.now();
                if (VERBOSE_DEBUG) console.log(`🔄 Updated lastAudioPlaybackTime - ${bufferSeconds.toFixed(1)}s of audio still playing`);
              }
              
              // Mark confirmation if in confirmation state
              if (currentState === STATES.CONFIRMATION) {
                stateMachine.updateData('_confirmationDelivered', true);
              }
              
              // Reset dynamic silence to default after turn completes
              currentSilenceDuration = VAD_CONFIG.silence_default;
              
              // Start confirmation recovery timer if this was a yes/no question
              // Use currentPromptText before it gets cleared
              const wasConfirmationPrompt = currentPromptText && (
                /\bIs that (correct|right)\??\s*$/i.test(currentPromptText) ||
                /\bYes or no\??\s*$/i.test(currentPromptText) ||
                /\bDid I get.+right\??\s*$/i.test(currentPromptText)
              );
              if (wasConfirmationPrompt) {
                startConfirmationRecoveryTimer();
              }
              
              // Process any pending input that arrived while response was in progress
              if (pendingUserInput && playBuffer.length <= 3200) {
                // Only process if buffer is nearly empty
                console.log(`📤 Processing queued input: "${pendingUserInput.substring(0, 50)}..."`);
                const input = dequeuePendingUserInput();
                processUserInput(input);
              }
              
              return; // Success - don't retry
            }
            
            // If audio was cut off or too short, log and retry
            if (audioWasCutOff) {
              console.log(`⚠️ Audio stream cut off (audio.done never received) - will retry`);
            } else if (transcriptComplete && audioTooShort) {
              console.log(`⚠️ Audio too short for transcript (${audioSeconds.toFixed(1)}s vs expected ~${expectedAudioLength.toFixed(1)}s) - likely cut off mid-sentence, will retry`);
            }
            
            // Transcript is actually incomplete or missing - retry
            let promptKey = currentPromptText || 'unknown';
            if (currentPromptText === SAFETY.check || (typeof currentPromptText === 'string' && currentPromptText.startsWith(CONFIRMATION.safety_retry))) {
              promptKey = SAFETY.check;
            }
            const retryCount = promptRetryCount[promptKey] || 0;
            const maxRetries = (promptKey === SAFETY.check) ? 1 : MAX_RETRIES_PER_PROMPT;
            
            if (retryCount >= maxRetries) {
              console.error(`🚨 INCOMPLETE RESPONSE ${retryCount + 1} TIMES - OFFERING LIVE AGENT TRANSFER`);
              responseInProgress = false;
              tts_active = false;
              audioStreamingStarted = false;
              currentPromptText = null;
              expectedTranscript = null;
              actualTranscript = null;
              offerTransferForCommunicationIssue('incomplete_response_retries_exceeded');
              return;
            }
            
            console.log(`⚠️ Response INCOMPLETE (audio ${audioSeconds.toFixed(1)}s, transcript ${actualTranscript?.length || 0} chars) - retrying (${retryCount + 1}/${maxRetries})`);
            
            promptRetryCount[promptKey] = retryCount + 1;
            responseInProgress = false;
            tts_active = false;
            audioStreamingStarted = false;
            totalAudioBytesSent = 0;
            lastAudioDeltaTime = null;
            audioDoneReceived = false;
            actualTranscript = null;
            // CRITICAL: Do NOT clear playBuffer. Unplayed audio is still queued; clearing
            // drops it. User would hear only the retry (e.g. "today?") and miss the rest.
            // Let buffer play out; retry audio will be appended via response.output_audio.delta.
            
            setTimeout(() => {
              let toSend = currentPromptText;
              if (promptKey === SAFETY.check && (promptRetryCount[SAFETY.check] || 0) === 1) {
                toSend = CONFIRMATION.safety_retry + ' ' + SAFETY.check;
              }
              if (toSend === GREETING.primary && stateMachine.getState() === STATES.GREETING) {
                sendGreetingRetry();
              } else if (toSend) {
                sendStatePrompt(toSend);
              } else {
                sendNextPromptIfNeeded();
              }
            }, 500);
            return;
          }
        } else {
          // Log what was said (or warn if no transcript)
          if (!actualTranscript && totalAudioBytesSent > 0) {
            const audioSeconds = totalAudioBytesSent / 8000;
            console.error(`⚠️ Response complete but NO TRANSCRIPT received! (${audioSeconds.toFixed(1)}s of audio played)`);
            console.error(`   Expected: "${expectedTranscript || 'unknown'}"`);
          }
          console.log(`✅ Response complete (state: ${currentState}${wasRejected ? ', rejected as off-script' : ''})`);
          const generatedSeconds = totalAudioBytesSent / 8000;
          const playedSeconds = playedAudioBytesSent / 8000;
          // Only a barge-in if the unplayed part is gone from the buffer; at
          // response.done the buffer is usually still playing out normally.
          if (generatedSeconds > 0 && playedSeconds + 0.15 < generatedSeconds && playBuffer.length === 0) {
            console.log(`🎤 Caller barged in: played ~${playedSeconds.toFixed(1)}s of ~${generatedSeconds.toFixed(1)}s before interruption`);
          }
          assistantTurnCount++;  // Track for filler spacing
          
          // Reset retry count on successful completion
          if (currentPromptText) {
            if (currentPromptText === SAFETY.check || (typeof currentPromptText === 'string' && currentPromptText.startsWith(CONFIRMATION.safety_retry))) {
              delete promptRetryCount[SAFETY.check];
            } else {
              delete promptRetryCount[currentPromptText];
            }
            currentPromptText = null;
            expectedTranscript = null;
            actualTranscript = null;
          }
          
          // If confirmation prompt was delivered and completed, mark it
          if (currentState === STATES.CONFIRMATION && !wasRejected) {
            stateMachine.updateData('_confirmationDelivered', true);
          }
          // If close state reached, mark it
          if (currentState === STATES.CLOSE && !wasRejected) {
            stateMachine.updateData('_closeStateReached', true);
          }
          
          // HANG UP only after goodbye TTS completes and buffer has played out (see audio pump)
          if (currentState === STATES.ENDED) {
            _callCompleted = true;  // Ensure no further prompts can fire
            stateMachine.updateData('_closeStateReached', true);
            stateMachine.intakeLog('state_event', { event: 'goodbye_tts_complete', buffer_seconds: (playBuffer.length / 8000).toFixed(1) });
            if (playBuffer.length === 0) {
              console.log(`📞 Goodbye TTS complete, buffer empty - disconnecting in ${endingDisconnectDelayMs}ms`);
              scheduleEndingDisconnect('goodbye_complete_buffer_empty', endingDisconnectDelayMs);
            } else {
              goodbyeCompletedWaitingForBuffer = true;  // the audio pump hangs up once it drains
              console.log(`📞 Goodbye TTS complete - will disconnect after buffer empties + ${endingDisconnectDelayMs}ms`);
            }
          }
        }
        responseInProgress = false;
        tts_active = false;
        audioStreamingStarted = false;  // Reset for next response

        // Reset dynamic silence to default after turn completes
        currentSilenceDuration = VAD_CONFIG.silence_default;

        // DEAD-AIR NET: the exchange died with us owing the next utterance —
        // cancelled with nothing in flight, or completed without delivering
        // the scripted prompt. Without this, the only remaining nets were the
        // 20s keep-alive / 45s monitor (observed: 22s of silence). Any
        // legitimate follow-up (transcript → prompt, response.created)
        // clears the watchdog before it fires.
        if (!_callCompleted && currentState !== STATES.ENDED && !pendingUserInput) {
          if (status === "cancelled") {
            armWatchdog(DEAD_AIR_RECOVERY_MS, 'response_cancelled', true);
          } else if (status !== "incomplete" && scriptedPromptUndelivered) {
            console.error(`🚨 Scripted prompt NOT delivered (expected: "${(completedPrompt || '').substring(0, 60)}...") - arming dead-air recovery`);
            armWatchdog(DEAD_AIR_RECOVERY_MS, 'scripted_prompt_undelivered', true);
          }
        }

        // Start confirmation recovery timer if we just sent a yes/no question
        // Detect by checking if the prompt contained confirmation language
        // Use completedPrompt (saved before nullifying) instead of expectedTranscript
        const isConfirmationPrompt = completedPrompt && (
          /\bIs that (correct|right)\??\s*$/i.test(completedPrompt) ||
          /\bYes or no\??\s*$/i.test(completedPrompt) ||
          /\bDid I get.+right\??\s*$/i.test(completedPrompt)
        );
        if (isConfirmationPrompt && status !== "cancelled") {
          startConfirmationRecoveryTimer();
        }
        
        // Process any pending input that arrived while response was in progress
        // Do not re-process once call is completed (would re-enter closing and repeat goodbye)
        if (pendingUserInput && playBuffer.length > 3200) {
          console.log(`⏳ Deferring queued input until buffer drains (${(playBuffer.length / 8000).toFixed(1)}s remaining)`);
        } else if (pendingUserInput && status !== "cancelled" && !_callCompleted && currentState !== STATES.ENDED) {
          console.log(`📤 Processing queued input: "${pendingUserInput.substring(0, 50)}..."`);
          const input = dequeuePendingUserInput();
          processUserInput(input);
        } else if (pendingUserInput && _callCompleted) {
          clearPendingUserInput("call_completed");  // Discard; no further logic once completed
        }
        break;
        
      case "input_audio_buffer.speech_started":
        // CRITICAL: Ignore phantom speech in the first 2 seconds after call connects
        // Line noise and connection artifacts can trigger false VAD detections
        const timeSinceCallStart = callConnectedTime ? Date.now() - callConnectedTime : 0;
        if (timeSinceCallStart < CALL_SETTLING_MS && !greetingSent) {
          console.log(`⏭️ Ignoring phantom speech (${timeSinceCallStart}ms since call start - settling period)`);
          // Don't process this speech event - it's likely connection noise
          break;
        }
        
        console.log("🎤 User speaking...");
        speechStartTime = Date.now();
        longSpeechBackchannelSent = false;
        
        // Reset global silence - user spoke, we're not stuck
        resetGlobalSilenceMonitor();
        
        // Clear any pending input - we'll get a fresh transcript
        clearPendingUserInput("speech_started");
        
        // Clear silence recovery timer - user is responding!
        clearSilenceRecoveryTimer();
        
        // Clear confirmation recovery timer - user is responding!
        clearConfirmationRecoveryTimer();
        
        // Reset acknowledgement tracking for new user turn
        backchannel.resetTurn();
        
        // BARGE-IN: Stop assistant audio when user speaks
        // ATOMIC CONFIRMATION: During critical states, let the prompt finish - no mid-sentence cutoff
        // EMAIL included so "I have X@Y. Is that right?" plays fully before accepting input
        // CLOSE included so "Is there anything else?" plays fully
        const currentStateForBargeIn = stateMachine.getState();
        // Never cancel or clear buffer when playing goodbye - let it finish then hangup
        if (currentStateForBargeIn === STATES.ENDED || _callCompleted) {
          console.log(`⏸️ User spoke during ENDED - letting goodbye finish`);
          break;
        }
        // During greeting playback, ignore barge-in so the full greeting plays (avoids false VAD cutting off intro)
        const sinceGreetingForBargeIn = greetingSentTime ? Date.now() - greetingSentTime : Infinity;
        if (currentStateForBargeIn === STATES.GREETING && sinceGreetingForBargeIn < GREETING_GUARD_MS) {
          console.log(`⏸️ Ignoring barge-in during greeting playback (${(sinceGreetingForBargeIn/1000).toFixed(1)}s since greeting)`);
          break;
        }
        if (playBuffer.length > 0 || responseInProgress) {
          // Strict isolation: always hard-stop assistant playback on barge-in (except ENDED/goodbye)
          console.log("🛑 Barge-in: stopping assistant audio");
          // More than 2 s of the recap still unplayed (or still being generated): whatever
          // the caller says next was said to a recap they did not hear in full.
          if (currentStateForBargeIn === STATES.CONFIRMATION && (!audioDoneReceived || playBuffer.length > 16000)) {
            recapCutShort = true;
            console.log(`📋 Recap cut short by barge-in (${(playBuffer.length / 8000).toFixed(1)}s unplayed${audioDoneReceived ? '' : ', still generating'})`);
          }
          cancelResponseAudio("barge_in", currentResponseId, {
            sendCancelToOpenAI: true,
            stopTwilioPlayback: true
          });
        }
        
        // Start long-speech backchannel timer (4-6 seconds)
        if (LONG_SPEECH_CONFIG.enabled && !longSpeechTimer) {
          longSpeechTimer = setTimeout(() => {
            if (!longSpeechBackchannelSent && speechStartTime) {
              const speechDuration = Date.now() - speechStartTime;
              if (speechDuration >= LONG_SPEECH_CONFIG.trigger_after_ms && 
                  speechDuration <= LONG_SPEECH_CONFIG.max_trigger_ms) {
                const phrase = LONG_SPEECH_CONFIG.phrases[
                  Math.floor(Math.random() * LONG_SPEECH_CONFIG.phrases.length)
                ];
                if (VERBOSE_DEBUG) console.log(`💬 Long-speech backchannel: "${phrase}" (${speechDuration}ms)`);
                longSpeechBackchannelSent = true;
                // Note: We don't actually speak this - just log it
                // OpenAI will naturally handle turn-taking
              }
            }
          }, LONG_SPEECH_CONFIG.trigger_after_ms);
        }
        break;
        
      case "input_audio_buffer.speech_stopped":
        const speechDuration = speechStartTime ? Date.now() - speechStartTime : 0;
        lastSpeechDurationMs = speechDuration;
        console.log(`🔇 User stopped speaking (${speechDuration}ms)`);
        stateMachine.intakeLog('speech_end', { duration_ms: speechDuration });
        
        if (longSpeechTimer) {
          clearTimeout(longSpeechTimer);
          longSpeechTimer = null;
        }
        speechStartTime = null;
        armWatchdog(WATCHDOG_MS, 'speech_end');
        
        // ===================================================================
        // CRITICAL: Cancel OpenAI's auto-response!
        // OpenAI's VAD triggers a response immediately when speech stops,
        // but the transcription takes 1-2 seconds to arrive. If we don't
        // cancel, the AI will respond with a generic "please continue" before
        // we even know what the user said.
        // 
        // EXCEPTION: If speech was very short (< 1 second), user might still
        // be thinking or about to continue. Wait a bit before canceling.
        // EXCEPTION: If we're in ENDED or _callCompleted, we're playing goodbye - do NOT cancel.
        // ===================================================================
        const stateForCancel = stateMachine.getState();
        if (stateForCancel === STATES.ENDED || _callCompleted) {
          console.log(`⏸️ Speech stopped during ENDED - not cancelling (goodbye playing)`);
          break;
        }
        if (openaiWs?.readyState === WebSocket.OPEN) {
          waitingForTranscription = true;
          transcriptWaitStartedAt = Date.now();
          suppressAutoResponseWhileTranscribing = true;
          if (speechDuration < 1000) {
            // Very short speech - wait a bit in case user continues
            setTimeout(() => {
              if (openaiWs?.readyState === WebSocket.OPEN && !speechStartTime) {
                if (stateMachine.getState() === STATES.ENDED || _callCompleted) return;
                if (!hasActiveAssistantOutput()) {
                  console.log(`⏭️ Pre-emptive cancel skipped (no active assistant response)`);
                  waitingForTranscription = true;
                  return;
                }
                console.log(`🛑 Pre-emptive cancel: stopping OpenAI auto-response (after short speech delay)`);
                cancelResponseAudio("preemptive_cancel_short_speech", currentResponseId, {
                  sendCancelToOpenAI: true,
                  stopTwilioPlayback: true
                });
                waitingForTranscription = true;
              }
            }, 500); // Wait 500ms to see if user continues
          } else {
            // Normal length speech - cancel immediately
            if (!hasActiveAssistantOutput()) {
              console.log(`⏭️ Pre-emptive cancel skipped (no active assistant response)`);
              waitingForTranscription = true;
              break;
            }
            console.log(`🛑 Pre-emptive cancel: stopping OpenAI auto-response`);
            cancelResponseAudio("preemptive_cancel", currentResponseId, {
              sendCancelToOpenAI: true,
              stopTwilioPlayback: true
            });
            // Mark that we're waiting for transcription
            waitingForTranscription = true;
          }
        }
        break;
        
      case "conversation.item.input_audio_transcription.completed":
        if (event.transcript) {
          const transcript = event.transcript.trim();
          console.log(`📝 User said: "${transcript}"`);
          stateMachine.intakeLog('transcript', { transcript: transcript.substring(0, 100) });

          waitingForTranscription = false;

          // ASR silence-hallucination filter: noise blips the VAD commits
          // transcribe as "Thank you." / "Bye." (~1.3s events). Drop them
          // silently — no re-prompt, no greeting retry (the re-asks were the
          // damage: replayed greetings and duplicate questions). Watchdog is
          // cleared so it can't fire a fallback off the phantom; auto-response
          // suppression stays armed so the model can't answer phantom audio.
          if (isLikelySilenceHallucination(transcript, lastSpeechDurationMs)) {
            console.log(`🔇 Dropping likely ASR silence-hallucination: "${transcript}" (speech ${lastSpeechDurationMs}ms)`);
            stateMachine.intakeLog('state_event', { event: 'silence_hallucination_dropped', transcript: transcript.substring(0, 40), duration_ms: lastSpeechDurationMs });
            clearWatchdog();
            break;
          }

          // Everything the caller actually said goes into the saved transcript,
          // including turns the guards below decide not to act on.
          transcriptRecorder.add('caller', transcript);

          const inGreeting = stateMachine.getState() === STATES.GREETING;
          const currentStateForTranscript = stateMachine.getState();
          const sinceGreeting = greetingSentTime ? Date.now() - greetingSentTime : Infinity;
          if (inGreeting && sinceGreeting < GREETING_GUARD_MS) {
            // CRITICAL: Even inside the greeting guard, always honor explicit transfer requests.
            // Older callers often interrupt immediately with "get me a person" - we must not drop that.
            if (detectRealPersonRequest(transcript, currentStateForTranscript)) {
              console.log(`🚨 Transfer request detected during greeting guard - honoring immediately: "${transcript}"`);
              transferToRealPerson();
              break;
            }
            console.log(`⏭️ Ignoring early transcript during greeting guard (${(sinceGreeting/1000).toFixed(1)}s since greeting)`);
            rejectNextResponseDueToGreetingGuard = true;  // Reject model's reply so we don't play e.g. "What's wrong with your generator?"
            break;
          }
          if (shouldIgnoreEarlyTranscript(transcript, currentStateForTranscript, sinceGreeting)) {
            console.log(`⏭️ Ignoring low-signal early transcript in ${currentStateForTranscript}: "${transcript}"`);
            if (currentStateForTranscript === STATES.INTENT) {
              const reprompt = stateMachine.getNextPrompt();
              if (reprompt) {
                sendStatePrompt(reprompt);
              }
            } else if (currentStateForTranscript === STATES.GREETING) {
              sendGreetingRetry();
            }
            break;
          }
          
          // SPEECH_END GATING: Do not evaluate transcript while user audio is still active (partial transcript)
          if (speechStartTime !== null) {
            console.log(`🔇 Transcript while user still speaking - queuing until speech_end: "${transcript.substring(0, 40)}..."`);
            queuePendingUserInput(transcript, "transcript_while_speaking");
            break;
          }
          
          clearConfirmationRecoveryTimer();

          // The watchdog gave up waiting and re-asked the question; this
          // transcript is the caller's answer to it. Cut the re-ask off and act
          // on the answer now rather than queuing it behind the re-ask (the
          // caller would hear the question again and answer it a second time).
          const cut = transcriptSupersedesRecovery({
            recoveryPromptInFlight,
            responseCreated: Boolean(currentResponseId),
            callCompleted: _callCompleted,
            inEndedState: stateMachine.getState() === STATES.ENDED,
          });
          if (cut === 'cut_now') {
            console.log(`✂️ Transcript landed during the watchdog re-ask - cutting the re-ask off and answering it: "${transcript.substring(0, 40)}..."`);
            cutRecoveryPrompt(currentResponseId, 'transcript_during_re_ask');
          } else if (cut === 'cut_on_create') {
            // The re-ask's response.create is out but OpenAI has not created it
            // yet: nothing to cancel, and a second response.create now would be
            // refused. Hold the answer; response.created cancels the re-ask and
            // acts on it. Bounded in case that event never comes.
            console.log(`✂️ Transcript landed before the watchdog re-ask was created - holding it to cut the re-ask on creation: "${transcript.substring(0, 40)}..."`);
            recoveryPromptInFlight = false;
            recoveryCutPending = mergePendingTranscript(recoveryCutPending, transcript);
            if (!recoveryCutTimer) {
              recoveryCutTimer = setTimeout(() => {
                recoveryCutTimer = null;
                const held = clearRecoveryCutHold();
                if (held && !_callCompleted) {
                  console.log(`⚠️ Watchdog re-ask never created within ${RECOVERY_CUT_HOLD_MS}ms - acting on the held answer`);
                  processUserInput(held);
                }
              }, RECOVERY_CUT_HOLD_MS);
            }
            break;
          }

          if (tts_active) {
            console.log(`🔒 TTS active - queuing transcript until playback completes: "${transcript.substring(0, 40)}..."`);
            queuePendingUserInput(transcript, "tts_active");
            return;
          }
          // If a response is in progress (streaming or about to stream), queue input.
          // Processing now can advance state while the current prompt is still in flight.
          if (responseInProgress) {
            console.log(`🎵 Response in progress - queuing input`);
            queuePendingUserInput(transcript, "response_in_progress");
            return;
          }

          // Merge any in-flight partial transcript fragments with this final transcript.
          if (pendingUserInput) {
            const mergedTranscript = mergePendingTranscript(pendingUserInput, transcript);
            clearPendingUserInput("merged_with_final_transcript");
            processUserInput(mergedTranscript);
            return;
          }
          
          // Process through state machine
          processUserInput(transcript);
        }
        break;

      case "conversation.item.input_audio_transcription.failed":
        // No transcript is coming for that turn: let the watchdog recover at
        // its own time instead of holding for one until the ceiling.
        console.error(`❌ Transcription failed: ${event.error?.message || JSON.stringify(event.error || {})}`);
        stateMachine.intakeLog('state_event', { event: 'transcription_failed' });
        waitingForTranscription = false;
        break;

      case "error":
        const errorMsg = event.error?.message || JSON.stringify(event.error);
        console.error(`❌ OpenAI error: ${errorMsg}`);
        
        // Check for voice-related errors and fall back
        if (!voiceInitialized && errorMsg.toLowerCase().includes('voice')) {
          if (callVoice !== OPENAI_VOICE_FALLBACK) {
            console.log(`⚠️ Voice "${callVoice}" failed, falling back to "${OPENAI_VOICE_FALLBACK}"`);
            callVoice = OPENAI_VOICE_FALLBACK;
            configureSession(callVoice);
          }
        }
        break;
        
      case "rate_limits.updated":
        // Ignore
        break;
        
      default:
        // Ignore frequent/spammy events
        const ignoredEvents = [
          'response.output_text.delta', 'response.output_audio_transcript.delta',
          'response.output_item.added', 'response.output_item.done', 
          'response.content_part.added', 'response.content_part.done', 
          'input_audio_buffer.committed', 'conversation.item.added', 'conversation.item.done',
          'conversation.item.input_audio_transcription.delta'
        ];
        if (!ignoredEvents.includes(event.type)) {
          console.log(`📨 OpenAI event: ${event.type}`);
        }
    }
  }
  
  // ============================================================================
  // SILENCE RECOVERY TIMER
  // ============================================================================
  // States where a question is waiting for a short factual answer. The
  // recap, the close and the name (spelling mode has its own prompts) are
  // left alone: there a caller may need time, and the keep-alive still
  // covers them.
  const SILENCE_REPROMPT_STATES = new Set([STATES.PHONE, STATES.EMAIL, STATES.DETAILS_BRANCH, STATES.ADDRESS, STATES.AVAILABILITY]);

  function startSilenceRecoveryTimer() {
    if (silenceRecoveryTimer) {
      clearTimeout(silenceRecoveryTimer);
      silenceRecoveryTimer = null;
    }
    if (_callCompleted || transferRequested || transferOfferPending) return;
    const currentState = stateMachine.getState();
    if (!SILENCE_REPROMPT_STATES.has(currentState)) return;
    const promptAtArm = currentPromptText;
    if (!promptAtArm || promptAtArm === silenceRepromptedFor) return; // one re-ask per prompt
    if (speechStartTime || pendingUserInput) return; // the caller is already answering

    silenceRecoveryTimer = setTimeout(() => {
      silenceRecoveryTimer = null;
      if (_callCompleted || transferRequested || transferOfferPending) return;
      if (tts_active || responseInProgress || playBuffer.length > 0) return; // Ava is talking
      if (speechStartTime || pendingUserInput) return; // the caller is talking
      const state = stateMachine.getState();
      if (!SILENCE_REPROMPT_STATES.has(state) || currentPromptText !== promptAtArm) return; // moved on
      if (openaiWs?.readyState !== WebSocket.OPEN) return;

      const prompt = stateMachine.getNextPrompt();
      if (!prompt) return;
      silenceRepromptedFor = promptAtArm;
      console.log(`⏰ Silence recovery: no answer ${Math.round(SILENCE_RECOVERY_MS / 1000)} s after the ${state} question; asking once more`);
      stateMachine.intakeLog('state_event', { event: 'silence_reprompt', state, after_ms: SILENCE_RECOVERY_MS });
      sendStatePrompt(prompt);
    }, SILENCE_RECOVERY_MS);
  }
  
  // ============================================================================
  // SEND RECOVERY PROMPT (forces complete re-statement, ignores previous)
  // ============================================================================
  function sendRecoveryPrompt(prompt) {
    if (openaiWs?.readyState === WebSocket.OPEN && !responseInProgress) {
      console.log(`🔄 Recovery prompt: "${prompt}"`);
      
      openaiWs.send(JSON.stringify({
        type: "response.create",
        response: {
          output_modalities: ["audio"],
          instructions: `IMPORTANT: Your previous response may have been cut off. 
The caller may not have heard you clearly.

Say this COMPLETE sentence FROM THE BEGINNING:
"${prompt}"

DO NOT continue from where you left off.
DO NOT say partial sentences.
Say the ENTIRE sentence above, word for word.`,
          max_output_tokens: 200
        }
      }));
    }
  }
  
  function clearSilenceRecoveryTimer() {
    if (silenceRecoveryTimer) {
      clearTimeout(silenceRecoveryTimer);
      silenceRecoveryTimer = null;
    }
  }
  
  // ============================================================================
  // CONFIRMATION RECOVERY TIMER - For yes/no questions that go unanswered
  // ============================================================================
  function startConfirmationRecoveryTimer() {
    // Clear any existing timer
    clearConfirmationRecoveryTimer();
    
    confirmationRecoveryTimer = setTimeout(() => {
      confirmationRecoveryTimer = null;
      if (_callCompleted) return;  // No recovery during/after closing
      
      const currentState = stateMachine.getState();
      if (currentState === STATES.ENDED) return;  // No recovery during goodbye
      
      // Only trigger if we're still waiting for input and not already responding
      if (!responseInProgress && !speechStartTime && openaiWs?.readyState === WebSocket.OPEN) {
        console.log(`⏰ Confirmation recovery: no response after ${CONFIRMATION_RECOVERY_MS}ms`);
        
        // Re-send a gentle "are you still there?" + the question
        const prompt = stateMachine.getNextPrompt();
        if (prompt) {
          sendStatePrompt("Are you still there? " + prompt);
        }
      }
    }, CONFIRMATION_RECOVERY_MS);
    
    console.log(`⏰ Started confirmation recovery timer (${CONFIRMATION_RECOVERY_MS}ms)`);
  }
  
  function clearConfirmationRecoveryTimer() {
    if (confirmationRecoveryTimer) {
      clearTimeout(confirmationRecoveryTimer);
      confirmationRecoveryTimer = null;
    }
  }
  
  // ============================================================================
  // GLOBAL SILENCE MONITOR - Never leave caller in silence
  // ============================================================================
  function startGlobalSilenceMonitor() {
    if (globalSilenceMonitor) {
      clearInterval(globalSilenceMonitor);
    }
    
    globalSilenceMonitor = setInterval(() => {
      if (_callCompleted) return;  // No recovery during/after closing
      
      const timeSinceLastAudio = Date.now() - lastAudioPlaybackTime;
      const hasAudioInBuffer = playBuffer.length > 0;
      const isUserSpeaking = speechStartTime !== null;
      const currentState = stateMachine.getState();
      
      // Do not run silence timeout while TTS is playing (email confirmation must play fully)
      if (tts_active) {
        return;
      }
      // Don't trigger during critical states (user needs time to listen and respond)
      if (currentState === STATES.CONFIRMATION || currentState === STATES.CLOSE || currentState === STATES.ENDED || 
          currentState === STATES.SAFETY_CHECK || currentState === STATES.GREETING || currentState === STATES.INTENT) {
        return;
      }
      
      // If we've been silent too long and no audio is playing and user isn't speaking
      if (timeSinceLastAudio >= GLOBAL_SILENCE_TIMEOUT_MS && !hasAudioInBuffer && !isUserSpeaking && !responseInProgress) {
        console.log(`⚠️ GLOBAL SILENCE DETECTED: ${(timeSinceLastAudio / 1000).toFixed(1)}s since last audio`);
        console.log(`   Re-prompting user instead of transferring`);
        
        // Reset the timer
        resetGlobalSilenceMonitor();
        
        // Re-prompt the user instead of transferring
        const prompt = stateMachine.getNextPrompt();
        if (prompt && openaiWs?.readyState === WebSocket.OPEN) {
          // Send a gentle "are you still there?" followed by the prompt
          sendStatePrompt("Are you still there? " + prompt);
        }
      } else if (timeSinceLastAudio >= GLOBAL_SILENCE_TIMEOUT_MS && !hasAudioInBuffer && !isUserSpeaking && responseInProgress) {
        // Response in progress but no audio - likely TTS failure
        console.error(`🚨 RESPONSE IN PROGRESS BUT NO AUDIO: ${(timeSinceLastAudio / 1000).toFixed(1)}s since last audio`);
        checkForTTSFailure();
      }
    }, 2000);  // Check every 2 seconds
  }
  
  function stopGlobalSilenceMonitor() {
    if (globalSilenceMonitor) {
      clearInterval(globalSilenceMonitor);
      globalSilenceMonitor = null;
    }
  }
  
  function resetGlobalSilenceMonitor() {
    lastAudioPlaybackTime = Date.now();
  }
  
  // ============================================================================
  // TTS FAILURE DETECTION AND RECOVERY
  // ============================================================================
  function clearAudioCompletionTimeout() {
    if (audioCompletionTimeout) {
      clearTimeout(audioCompletionTimeout);
      audioCompletionTimeout = null;
    }
  }

  // Arm the TTS-failure timeout at response.create time. Previously only
  // response.created armed it — if OpenAI rejects the create (e.g.
  // "Conversation already has an active response"), no lifecycle event ever
  // arrives and responseInProgress wedges true, which disables the watchdog,
  // keep-alive recovery, and silence recovery simultaneously.
  // checkForTTSFailure() unwedges with bounded retries → transfer offer.
  function armTtsFailureTimeout() {
    clearAudioCompletionTimeout();
    audioCompletionTimeout = setTimeout(() => {
      checkForTTSFailure();
    }, TTS_FAILURE_TIMEOUT_MS);
  }
  
  function checkForTTSFailure() {
    if (!responseInProgress) {
      return; // Not waiting for a response
    }
    
    const timeSinceLastAudio = lastAudioDeltaTime ? Date.now() - lastAudioDeltaTime : TTS_FAILURE_TIMEOUT_MS;
    const audioSeconds = totalAudioBytesSent / 8000;
    
    // Check if audio stopped mid-sentence
    const audioStoppedMidSentence = (
      audioStreamingStarted &&  // Audio started
      !audioDoneReceived &&    // But audio.done never arrived
      timeSinceLastAudio >= TTS_FAILURE_TIMEOUT_MS &&  // And it's been too long
      audioSeconds > 0 && audioSeconds < 5  // And we got some audio but not enough (likely cut off)
    );
    
    // Check if no audio was generated at all
    const noAudioGenerated = (
      !audioStreamingStarted &&  // No audio started
      timeSinceLastAudio >= TTS_FAILURE_TIMEOUT_MS  // And it's been too long
    );
    
    if (audioStoppedMidSentence || noAudioGenerated) {
      console.error(`❌ TTS FAILURE DETECTED:`);
      console.error(`   Audio streaming started: ${audioStreamingStarted}`);
      console.error(`   Audio done received: ${audioDoneReceived}`);
      console.error(`   Time since last audio: ${timeSinceLastAudio}ms`);
      console.error(`   Audio seconds: ${audioSeconds.toFixed(2)}s`);
      console.error(`   Current prompt: "${currentPromptText}"`);
      
      // Cancel current response
      if (currentResponseId && openaiWs?.readyState === WebSocket.OPEN) {
        console.log(`🛑 Cancelling failed response`);
        cancelResponseAudio("tts_failure", currentResponseId, {
          sendCancelToOpenAI: true,
          stopTwilioPlayback: true
        });
      }
      
      // Check retry count; safety question: 1 retry (apology + full question), then offer transfer
      let promptKey = currentPromptText || 'unknown';
      if (currentPromptText === SAFETY.check || (typeof currentPromptText === 'string' && currentPromptText.startsWith(CONFIRMATION.safety_retry))) {
        promptKey = SAFETY.check;
      }
      const retryCount = promptRetryCount[promptKey] || 0;
      const maxRetries = (promptKey === SAFETY.check) ? 1 : MAX_RETRIES_PER_PROMPT;
      
      if (retryCount >= maxRetries) {
        console.error(`🚨 TTS FAILED ${retryCount + 1} TIMES - OFFERING LIVE AGENT TRANSFER`);
        offerTransferForCommunicationIssue('tts_failure_retries_exceeded');
        return;
      }
      
      promptRetryCount[promptKey] = retryCount + 1;
      console.log(`🔄 Retrying prompt (attempt ${retryCount + 1}/${maxRetries})`);
      
      responseInProgress = false;
      tts_active = false;
      audioStreamingStarted = false;
      totalAudioBytesSent = 0;
      lastAudioDeltaTime = null;
      audioDoneReceived = false;
      clearAudioBuffer("tts_retry", currentResponseId);
      
      setTimeout(() => {
        let toSend = currentPromptText;
        if (promptKey === SAFETY.check && (promptRetryCount[SAFETY.check] || 0) === 1) {
          toSend = CONFIRMATION.safety_retry + ' ' + SAFETY.check;
        }
        if (toSend) {
          console.log(`🔄 Retrying: "${toSend.substring(0, 60)}..."`);
          sendStatePrompt(toSend);
        } else {
          sendNextPromptIfNeeded();
        }
      }, 500);
    }
  }
  
  // ============================================================================
  // SEND GREETING
  // ============================================================================
  function sendGreeting() {
    if (openaiWs?.readyState !== WebSocket.OPEN) return;
    if (responseInProgress) {
      console.log("⏳ Skipping greeting - response in progress");
      return;
    }
    console.log("👋 Sending greeting");
    greetingSent = true;
    greetingSentTime = Date.now();
    currentPromptText = GREETING.primary;
    expectedTranscript = GREETING.primary;
    responseInProgress = true;
    armTtsFailureTimeout();
    
    openaiWs.send(JSON.stringify({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        instructions: `Greet the caller. Say exactly: "${GREETING.primary}"

Speak at a normal conversational pace - not slow or formal. Use contractions. Sound natural and friendly, like a real person answering the phone.`,
        max_output_tokens: 300
      }
    }));
  }
  
  // Greeting retry (INCOMPLETE / "hello?" repeat): strict repeat-only, no "connect you" / "real person"
  function sendGreetingRetry() {
    if (openaiWs?.readyState !== WebSocket.OPEN) return;
    if (responseInProgress) {
      console.log("⏳ Skipping greeting retry - response in progress");
      return;
    }
    console.log("👋 Sending greeting retry (strict repeat-only)");
    // Like sendStatePrompt: this is our own prompt, not the auto-response the
    // speech_end suppression is for. Left armed, the suppression cancelled the
    // retry the moment it was created (staging call 20:53 UTC Nov 3 2026: the
    // caller's "Hello?" got silence twice), and the watchdog must not fire
    // its own greeting on top of this one.
    suppressAutoResponseWhileTranscribing = false;
    clearWatchdog();
    recoveryPromptInFlight = false;
    currentPromptText = GREETING.primary;
    expectedTranscript = GREETING.primary;
    responseInProgress = true;
    armTtsFailureTimeout();
    openaiWs.send(JSON.stringify({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        instructions: `CRITICAL - REPEAT CUT-OFF GREETING ONLY:

The previous greeting was cut off. You must REPEAT the full greeting from the start.

Say EXACTLY and ONLY this text, word for word:
"${GREETING.primary}"

STRICT RULES:
- Do NOT acknowledge any user input. Do NOT say "got it", "connecting you", "let me connect", "real person", or anything else.
- Do NOT interpret "A real person is available on request" as a user request. That is part of the greeting you are repeating.
- IGNORE any user message. You are ONLY repeating the cut-off greeting.
- Say ONLY the exact text above. Nothing before it, nothing after it.`,
        max_output_tokens: 300
      }
    }));
  }
  
  // ============================================================================
  // SEND MICRO-RESPONSE (backchannel)
  // ============================================================================
  function sendMicroResponse(phrase) {
    if (openaiWs?.readyState === WebSocket.OPEN && !responseInProgress) {
      openaiWs.send(JSON.stringify(createMicroResponsePayload(phrase)));
    }
  }
  
  // ============================================================================
  // GET BACKCHANNEL CONTEXT
  // ============================================================================
  function getBackchannelContext() {
    const state = stateMachine.getState();
    
    if (state === STATES.CONFIRMATION) {
      return 'before_confirmation';
    }
    if ([STATES.NAME, STATES.PHONE, STATES.EMAIL, STATES.ADDRESS, STATES.AVAILABILITY].includes(state)) {
      return 'after_capture';
    }
    return 'general';
  }
  
  // ============================================================================
  // PROCESS USER INPUT THROUGH STATE MACHINE
  // ============================================================================
  
  // Track if we've already processed this turn's input
  let lastProcessedTranscript = null;
  
  function processUserInput(transcript) {
    if (_callCompleted) return;  // Terminal: no further TTS or logic once closing ran
    // Clear suppression only when we begin explicit transcript handling.
    // This closes the race where an unsolicited auto-response can start
    // between transcription completion and state-machine processing.
    suppressAutoResponseWhileTranscribing = false;
    // ENDED state: goodbye is playing or queued. No further processing.
    if (stateMachine.getState() === STATES.ENDED) {
      console.log(`⏭️ In ENDED state - ignoring input`);
      return;
    }
    // TTS guardrail: no state change while TTS is playing (email confirmation atomic)
    if (tts_active) {
      console.log(`🔒 processUserInput deferred - TTS active, queuing`);
      queuePendingUserInput(transcript, "tts_active_process_input");
      return;
    }
    // Clear silence timer if still active
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
    
    // Avoid processing the same transcript twice
    // But if it's a duplicate, re-prompt the user after a short delay
    // EXCEPTION: In confirmation/close states, accept any clear yes/no even if
    // duplicate. The caller answers the availability read-back and then the
    // final recap with the same words ("Yes, that's correct."); treating the
    // second as a duplicate re-read the recap and the call never closed.
    if (transcript === lastProcessedTranscript) {
      const state = stateMachine.getState();
      // Strip trailing punctuation before matching (user says "Yes." not "Yes")
      const cleaned = transcript.trim().replace(/[.,!?]+$/, '');
      const isAffirmative = /^(sounds\s+good|all\s+good|good)$/i.test(cleaned) || isClearYesOrNo(transcript);
      if ((state === STATES.CONFIRMATION || state === STATES.CLOSE) && isAffirmative) {
        console.log(`✅ Accepting "${transcript}" in ${state} (not treating as duplicate)`);
        lastProcessedTranscript = null; // allow this one through
      } else {
        console.log(`⏭️ Skipping duplicate transcript - will re-prompt`);
        setTimeout(() => {
          if (!responseInProgress && openaiWs?.readyState === WebSocket.OPEN) {
            const prompt = stateMachine.getNextPrompt();
            if (prompt) {
              console.log(`🔄 Re-prompting after duplicate: "${prompt}"`);
              sendStatePrompt("Sorry, I didn't catch that. " + prompt);
            }
          }
        }, 1500);
        return;
      }
    }
    lastProcessedTranscript = transcript;
    
    // If OpenAI is already speaking (audio streaming), let it finish
    // We'll just update our state machine without sending a new response
    if (audioStreamingStarted && responseInProgress) {
      console.log(`🎵 Audio already streaming - updating state only, no new response`);
      updateStateOnly(transcript);
      return;
    }
    
    // If response just started but no audio yet, we can safely cancel and take over
    // Unless we're in ENDED - then we're delivering goodbye, don't cancel
    if (responseInProgress && !audioStreamingStarted) {
      const stateNow = stateMachine.getState();
      if (stateNow !== STATES.ENDED && !_callCompleted) {
        console.log(`🛑 Cancelling OpenAI auto-response (no audio yet)`);
        cancelResponseAudio("cancel_no_audio_yet", currentResponseId, {
          sendCancelToOpenAI: true,
          stopTwilioPlayback: true
        });
      }
    }
    
    // Process immediately - no delay needed for name collection
    // The state machine will handle the transition and send the next prompt
    doProcessUserInput(transcript);
  }
  
  // Update state machine without sending a new response
  // (used when OpenAI is already speaking)
  function updateStateOnly(transcript) {
    const currentState = stateMachine.getState();
    const lowerTranscript = transcript.toLowerCase();
    const currentData = stateMachine.getData();
    
    console.log(`📊 State update only (no response): ${currentState}`);
    
    // Intent classification - only if intent is NOT already locked
    let analysis = {};
    if ((currentState === STATES.GREETING || currentState === STATES.INTENT) && !currentData.intent) {
      const intentResult = classifyIntent(lowerTranscript);
      // Handle both simple intent (string) and complex intent (object with isNew flag)
      if (intentResult && typeof intentResult === 'object') {
        analysis.intent = intentResult.intent;
        analysis.isNewInstallation = intentResult.isNew;
        console.log(`📋 Detected intent: ${analysis.intent} (new installation: ${analysis.isNewInstallation})`);
      } else if (intentResult) {
        analysis.intent = intentResult;
        console.log(`📋 Detected intent: ${analysis.intent}`);
      }
    }
    
    // Process through state machine to update state
    const result = stateMachine.processInput(transcript, analysis);
    console.log(`📍 State updated to: ${result.nextState}`);
    
    // Don't send a response - let OpenAI's current response finish
  }
  
  // Send the next prompt based on current state (used for recovery)
  function sendNextPromptIfNeeded() {
    if (responseInProgress) {
      console.log(`⏳ Skipping recovery prompt - response in progress`);
      return;
    }
    
    const prompt = stateMachine.getNextPrompt();
    if (prompt) {
      console.log(`🔄 Recovery: sending prompt for state ${stateMachine.getState()}`);
      sendStatePrompt(prompt);
    }
  }
  
  // ============================================================================
  // TRANSFER CALL TO REAL PERSON
  // ============================================================================
  async function transferToRealPerson() {
    if (transferRequested) {
      console.log("⚠️ Transfer already requested, skipping");
      return;
    }
    
    transferRequested = true;
    console.log("🔄 Transferring call to real person...");

    // The daily smoke call's scripted caller must never ring the live line:
    // end the call instead (the smoke check reports the attempted transfer).
    if (smokeCall.isSmokeCaller(callerNumber)) {
      console.warn('🧪 Daily smoke call: Ava tried to transfer; ending the call instead of ringing the live line');
      if (twilioWs?.readyState === WebSocket.OPEN) twilioWs.close();
      return;
    }

    cancelResponseAudio("transfer", currentResponseId, {
      sendCancelToOpenAI: true,
      stopTwilioPlayback: true
    });
    
    // Close OpenAI connection
    if (openaiWs?.readyState === WebSocket.OPEN) {
      try {
        console.log(`🔌 OPENAI_STREAM_FORCE_CLOSED reason=transfer`);
        openaiWs.close();
      } catch (e) {
        console.error("❌ Error closing OpenAI connection:", e);
      }
    }
    
    // Transfer using Twilio REST API if callSid and transfer number are available
    if (callSid && TRANSFER_PHONE_NUMBER && twilioClient) {
      try {
        if (!baseUrl) {
          throw new Error("BASE_URL not configured and cannot be determined from request");
        }
        
        const transferUrl = `${baseUrl}/twilio/transfer?callerNumber=${encodeURIComponent(callerNumber || '')}`;
        
        console.log(`📞 Transferring call ${callSid} to ${TRANSFER_PHONE_NUMBER} via ${transferUrl}`);
        await twilioClient.calls(callSid).update({
          url: transferUrl,
          method: 'POST'
        });
      } catch (error) {
        console.error("❌ Error transferring call:", error);
        // Fallback: close the connection and let Twilio handle it
        if (twilioWs?.readyState === WebSocket.OPEN) {
          twilioWs.close();
        }
      }
    } else {
      console.log("⚠️ Transfer not configured - callSid, transfer number, or Twilio client missing");
      console.log(`   callSid: ${callSid ? 'present' : 'missing'}, transfer number: ${TRANSFER_PHONE_NUMBER ? 'present' : 'missing'}, client: ${twilioClient ? 'present' : 'missing'}`);
      // Close Twilio connection as fallback
      if (twilioWs?.readyState === WebSocket.OPEN) {
        twilioWs.close();
      }
    }
  }
  
  function isYesResponse(text) {
    return /\b(yes|yeah|yep|please do|do it|sure|okay|ok|go ahead|that works|transfer me)\b/i.test(text);
  }
  
  function isNoResponse(text) {
    return /\b(no|nope|nah|not now|don't|do not|keep going|continue|that's okay|thats okay)\b/i.test(text);
  }
  
  function offerTransferForCommunicationIssue(reason) {
    if (transferRequested || _callCompleted) return;
    if (transferOfferPending) {
      console.log(`⚠️ Transfer offer already pending (reason=${reason})`);
      return;
    }
    console.warn(`⚠️ Offering live-agent transfer due to communication issue: ${reason}`);
    // The response that failed is over; without this the offer was skipped
    // ("response in progress") yet left pending, and the caller's next "yes"
    // (to a question they had heard) transferred them to a live agent.
    responseInProgress = false;
    tts_active = false;
    audioStreamingStarted = false;
    sendStatePrompt(TRANSFER_OFFER_PROMPT);
    // Pending only once the offer was actually sent.
    transferOfferPending = currentPromptText === TRANSFER_OFFER_PROMPT;
    if (!transferOfferPending) console.warn('⚠️ Transfer offer could not be spoken; continuing without it');
  }
  
  function doProcessUserInput(transcript) {
    const currentState = stateMachine.getState();
    const lowerTranscript = transcript.toLowerCase().trim();
    const currentData = stateMachine.getData();
    
    console.log(`🔄 Processing input in state ${currentState}: "${transcript.substring(0, 50)}..."`);
    
    // Transfer offers for communication failures are opt-in only.
    if (transferOfferPending) {
      if (isYesResponse(lowerTranscript)) {
        console.log("✅ Caller accepted live-agent transfer offer");
        transferOfferPending = false;
        transferToRealPerson();
        return;
      }
      if (isNoResponse(lowerTranscript)) {
        console.log("↩️ Caller declined live-agent transfer offer, continuing intake");
        transferOfferPending = false;
        const promptToResume = stateMachine.getNextPrompt();
        if (promptToResume) sendStatePrompt(promptToResume);
        return;
      }
      console.log("❓ Transfer offer pending but response was unclear - re-asking");
      sendStatePrompt(TRANSFER_OFFER_PROMPT);
      return;
    }
    
    // CRITICAL: Check for real person request FIRST - stop AI flow immediately
    if (detectRealPersonRequest(transcript, currentState)) {
      console.log("🚨 Real person requested - stopping AI flow and transferring immediately");
      transferToRealPerson();
      return; // Stop processing - don't continue AI flow
    }
    
    // "Hello?" / "Anybody there?" / "Repeat" - caller didn't hear us, retry last prompt
    const shortUtterance = transcript.trim().length < 35;
    const explicitRepeat = /\b(repeat|say that again|say again|come again|didn\'?t hear|can\'?t hear|anybody there|anyone there)\b/i.test(lowerTranscript);
    const repeatRequest = (shortUtterance && /\b(hello\??|hey\??|hi\??)\b/i.test(lowerTranscript)) || explicitRepeat;
    
    // Check for repeat request - use currentPromptText if available, otherwise get prompt from state machine
    if (repeatRequest && ![STATES.CONFIRMATION, STATES.CLOSE, STATES.ENDED].includes(currentState)) {
      const promptToRepeat = currentPromptText || stateMachine.getNextPrompt();
      if (promptToRepeat) {
        console.log(`🔄 User said "${transcript}" - repeating last prompt`);
        if (promptToRepeat === GREETING.primary && currentState === STATES.GREETING) {
          sendGreetingRetry();
        } else {
          sendStatePrompt(promptToRepeat);
        }
        return;
      }
    }
    
    // Intent classification - only if intent is NOT already locked
    let analysis = {};
    if ((currentState === STATES.GREETING || currentState === STATES.INTENT) && !currentData.intent) {
      const intentResult = classifyIntent(lowerTranscript);
      // Handle both simple intent (string) and complex intent (object with isNew flag)
      if (intentResult && typeof intentResult === 'object') {
        analysis.intent = intentResult.intent;
        analysis.isNewInstallation = intentResult.isNew;
        console.log(`📋 Detected intent: ${analysis.intent} (new installation: ${analysis.isNewInstallation})`);
      } else if (intentResult) {
        analysis.intent = intentResult;
        console.log(`📋 Detected intent: ${analysis.intent}`);
      }
    } else if (currentData.intent) {
      console.log(`📋 Intent already locked: ${currentData.intent} - skipping classification`);
    }
    if (currentState === STATES.CONFIRMATION && recapCutShort && recapReplays < 1) {
      analysis.recapCutShort = true;
    }

    // Process through state machine
    const result = stateMachine.processInput(transcript, analysis);
    if (result.recapReplayed) {
      recapReplays++;
      recapCutShort = false;
    }

    console.log(`📍 State machine result: nextState=${result.nextState}, action=${result.action}`);
    
    // Generate appropriate response based on state machine result
    if (result.action === 'end' || result.action === 'end_call') {
      if (_callCompleted) {
        console.log(`⏭️ Call already completed - ignoring end_call (idempotent)`);
        return;
      }
      // Terminal transition: stop in-flight audio/prompts and lock processing immediately.
      console.log(`👋 End of call - delivering goodbye (single run)`);
      stateMachine.intakeLog('state_event', { event: 'closing_started', state: 'ended' });
      stateMachine.updateData('_closeStateReached', true);
      const goodbyePrompt = result.prompt || CLOSE.goodbye;
      clearPendingUserInput("terminal_end_call"); // Discard stale queued input once ending begins
      cancelResponseAudio("terminal_end_call", currentResponseId, {
        sendCancelToOpenAI: true,
        stopTwilioPlayback: true
      });
      _callCompleted = true; // Lock out follow-up processing before terminal prompt is sent
      endingDisconnectDelayMs = (goodbyePrompt === SAFETY.emergency_response) ? EMERGENCY_DISCONNECT_MS : GOODBYE_BUFFER_MS;
      sendStatePrompt(goodbyePrompt, { allowDuringCompleted: true });
      console.log(`🔒 _callCompleted = true (no further prompts allowed)`);
      if (closingFailsafeTimer) clearTimeout(closingFailsafeTimer);
      closingFailsafeTimer = setTimeout(() => {
        closingFailsafeTimer = null;
        if (twilioWs && twilioWs.readyState === WebSocket.OPEN) {
          console.log(`📞 Closing fail-safe: forcing hangup after ${CLOSING_FAILSAFE_MS}ms`);
          stateMachine.intakeLog('state_event', { event: 'failsafe_hangup', elapsed_ms: CLOSING_FAILSAFE_MS });
          twilioWs.close(1000, 'Call completed');
        }
      }, CLOSING_FAILSAFE_MS);
    } else if (result.action === 'wait') {
      // Incomplete utterance detected - wait silently for user to continue
      // Don't send any prompt, just let the user keep talking
      console.log(`⏳ Waiting for user to continue (incomplete utterance)`);
      return;  // Don't send any prompt
    } else if (result.prompt) {
      // CRITICAL: Always use scripted prompts, never let AI go off-script
      // This ensures AI follows the state machine exactly
      sendStatePrompt(result.prompt);
    } else if (result.action === 'redirect_out_of_scope') {
      // Handle out-of-scope request with polite redirect
      sendOutOfScopeResponse(transcript);
    } else if (result.action === 'transfer_after_prompt') {
      // Say the apology message then transfer
      if (result.prompt) {
        sendStatePrompt(result.prompt);
      }
      setTimeout(() => {
        transferToRealPerson();
      }, 4000);
    } else if (result.action === 'classify_intent') {
      // Only for intent classification (greeting -> intent transition)
      // Use natural response but keep it brief and on-topic
      sendNaturalResponse(transcript, result.action);
    } else if (result.action === 'answer_question' || result.action === 'handle_correction') {
      // Handle corrections in confirmation state
      if (result.action === 'handle_correction' && result.prompt) {
        // If state machine returned a prompt for correction, use it
        sendStatePrompt(result.prompt);
      } else {
        const currentStateForAction = stateMachine.getState();
        // CLOSE state: user asked a follow-up question. Answer naturally, then ask "anything else?" once more.
        if (currentStateForAction === STATES.CLOSE) {
          console.log(`💬 Answering follow-up question in CLOSE state: "${transcript.substring(0, 50)}"`);
          // Reset the flag so "anything else?" can be asked ONE more time after answering
          stateMachine.updateData('_anythingElsePrompted', false);
          sendNaturalResponse(transcript, result.action);
        } else {
          // Other states: get the next prompt from state machine
          const fallbackPrompt = stateMachine.getNextPrompt();
          if (fallbackPrompt) {
            sendStatePrompt(fallbackPrompt);
          } else {
            // Last resort: use natural response but keep it brief
            sendNaturalResponse(transcript, result.action);
          }
        }
      }
    }
  }
  
  // ============================================================================
  // SEND OUT OF SCOPE RESPONSE
  // ============================================================================
  function sendOutOfScopeResponse(transcript) {
    if (_callCompleted) return;
    console.log(`🚫 Out-of-scope request - transferring to team member`);
    if (openaiWs?.readyState === WebSocket.OPEN && !responseInProgress) {
      responseInProgress = true;
      armTtsFailureTimeout();
      openaiWs.send(JSON.stringify({
        type: "response.create",
        response: {
          output_modalities: ["audio"],
          instructions: `Say exactly: "I'm sorry, I'm not able to help with that directly. Let me connect you with a team member who can assist you."`,
          max_output_tokens: 80
        }
      }));
      // Transfer after brief delay to let the message play
      setTimeout(() => {
        transferToRealPerson();
      }, 3500);
    }
  }
  
  // ============================================================================
  // SEND STATE PROMPT
  // ============================================================================
  function sendStatePrompt(prompt, options = {}) {
    const { allowDuringCompleted = false } = options;
    if (openaiWs?.readyState !== WebSocket.OPEN) return;
    if (_callCompleted && !allowDuringCompleted) return;
    suppressAutoResponseWhileTranscribing = false; // Explicit scripted prompt should not be auto-suppressed
    clearWatchdog();
    if (responseInProgress) {
      console.log(`⏳ Skipping prompt - response in progress`);
      return;
    }
    recoveryPromptInFlight = false;  // armWatchdog() sets it after this call when the prompt is its re-ask
    // Clear only truly stale queued input; preserve fresh speech fragments so
    // user corrections are not dropped during barge-in/cancel loops.
    if (pendingUserInput) {
      const ageMs = pendingUserInputMeta.queuedAtMs ? (Date.now() - pendingUserInputMeta.queuedAtMs) : 0;
      const veryOld = ageMs > 15000;
      if (veryOld) {
        clearPendingUserInput("aged_out");
      } else {
        console.log(`🧠 Preserving queued input while sending prompt (age=${ageMs}ms, reason=${pendingUserInputMeta.reason || "unknown"})`);
      }
    }
    const currentState = stateMachine.getState();
    console.log(`🗣️ State prompt: "${prompt}"`);
    stateMachine.intakeLog('prompt', { prompt: prompt.substring(0, 120) });
    
    // LOGGING: Detect spelling playback prompts (for debugging TTS cutoffs)
    if (VERBOSE_DEBUG) {
      const hasSpelling = /\b([A-Z]\s){2,}[A-Z]\.?\b/.test(prompt) || /\b[A-Z]\s[A-Z]\s[A-Z]\b/.test(prompt);
      if (hasSpelling) {
        console.log(`🔤 TTS SPELLING START: Prompt contains spelled content`);
        console.log(`🔤 Spelled prompt length: ${prompt.length} chars`);
      }
    }
    
    // Track the prompt for failure detection
    currentPromptText = prompt;
    expectedTranscript = prompt;  // Store expected transcript
    
    // Arm failure timeout at create-time (catches rejected response.create)
    armTtsFailureTimeout();
    
    responseInProgress = true;
    
    // CRITICAL: For CONFIRMATION and CLOSE states, use STRICT instructions
    // Do NOT allow AI to go off-script or continue beyond the prompt
    let instructions = '';
    let maxTokens = 500;
    
    if (currentState === STATES.CONFIRMATION) {
      // Confirmation prompt must be delivered completely and uninterrupted
      // After user confirms, IMMEDIATELY proceed - no additional commentary
      instructions = `CRITICAL - CONFIRMATION STATE:

Say EXACTLY this text word-for-word:
"${prompt}"

STRICT RULES:
- Say ONLY the text above, nothing else
- DO NOT add commentary, thanks, or additional questions
- DO NOT say "Great, I've got that" or "We'll be in touch" - that comes AFTER confirmation
- DO NOT continue beyond this prompt
- After saying the text, STOP and wait for the caller
- Ignore anything the caller said earlier in this conversation (a "yes" to a
  previous question is NOT an answer to this one). Never skip ahead to
  "Is there anything else I can help with today?" and never ask what needs
  correcting: the next line is always given to you separately.

DO NOT DEVIATE FROM THE SCRIPT.`;
      maxTokens = 1200; // More tokens for long confirmation recap
    } else if (currentState === STATES.CLOSE || currentState === STATES.ENDED) {
      // Close/Ended state - deliver goodbye cleanly, single hardcoded string
      instructions = `CRITICAL - CLOSING STATE:

Say EXACTLY this text word-for-word:
"${prompt}"

STRICT RULES:
- Say ONLY the text above, nothing else
- DO NOT add commentary or continue beyond this prompt
- DO NOT mention technicians, appointments, or scheduling
- DO NOT offer transfer or mention live agents unless the caller explicitly asked
- DO NOT say "I'll have someone reach out" or "confirm an appointment"
- After saying the text, STOP. The call is complete.
- No additional sentences, no follow-ups.

FORBIDDEN: technician, tech, schedule, appointment, next week, confirm, transfer, live agent, real person

DO NOT DEVIATE FROM THE SCRIPT.`;
      maxTokens = 300;
    } else {
      // Other states - FORCE EXACT OUTPUT
      // The AI has been going off-script. Use extremely strict formatting.
      instructions = `[STRICT SCRIPT MODE]

SAY EXACTLY THIS AND NOTHING ELSE:
"${prompt}"

CRITICAL RULES:
1. Say the EXACT text in quotes above - word for word
2. Do NOT add "Got it", "Sure", "Thanks for clarifying", "Great", or ANY prefix
3. Do NOT add ANY suffix or follow-up
4. Do NOT mention appointments, scheduling, or follow-ups
5. Do NOT say anything helpful or conversational
6. After the script text, STOP IMMEDIATELY - zero additional words

FORBIDDEN PHRASES (instant failure):
- "Got it" / "Sure" / "Thanks" / "Great" / "Awesome" / "Perfect"
- "thanks for clarifying" / "I understand" / "No problem"
- "I'll have someone" / "we'll reach out" / "confirm an appointment"
- "technician" / "tech" / "service person" / "send someone"
- "schedule" / "scheduling" / "appointment" / "book" / "booking"
- "next week" / "this week" / ANY day name
- ANY time reference not in the script
- ANY question not in the script

REMEMBER: No technicians. No scheduling. Availability only. Human follow-up only.

You are a script-reading robot. Read the script. Stop.`;
      maxTokens = 150; // Very short to prevent rambling
    }
    
    openaiWs.send(JSON.stringify({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        instructions: instructions,
        max_output_tokens: maxTokens
      }
    }));
  }
  
  // ============================================================================
  // SEND NATURAL RESPONSE (let model generate)
  // ============================================================================
  function sendNaturalResponse(userInput, action) {
    if (openaiWs?.readyState !== WebSocket.OPEN) return;
    if (_callCompleted) return;  // No further TTS once closing ran
    if (responseInProgress) {
      console.log(`⏳ Skipping natural response - response in progress`);
      return;
    }
    
    const state = stateMachine.getState();
    const data = stateMachine.getData();
    
    console.log(`💬 Natural response: action=${action}, state=${state}`);
    
    // STRICT COLLECTION ORDER - the AI must follow this exactly
    const collectionOrder = `
STRICT INTAKE ORDER - YOU MUST FOLLOW THIS:
1. Understand what they need (HVAC service, installation, generator, energy efficiency program, membership, existing project)
2. If it's a service issue: Ask about safety first (smoke, gas smell, sparks?)
3. Ask for first AND last name
4. Ask for phone number
5. Ask for email (optional)
6. Ask about the situation/problem details
7. Ask for service address
8. Ask for availability
9. Read back ALL info for confirmation
DO NOT SKIP ANY STEP. DO NOT ASK FOR ADDRESS BEFORE PHONE.`;
    
    let instruction = '';
    
    // CRITICAL RULES for ALL natural responses
    const forbiddenRules = `
FORBIDDEN - NEVER SAY:
- "next week" or "this week"
- "lock in a time" or "get you scheduled"
- "What day does next week work"
- "Thursday it is" or any day confirmation
- "we'll confirm everything"
- "let me pull up available times"
- Any scheduling language

You do NOT schedule. You only collect information.`;

    if (action === 'classify_intent') {
      instruction = `Caller said: "${userInput}"

You are an intake receptionist. Figure out what they need.

ALLOWED SERVICES ONLY:
- HVAC (heating, AC, service, maintenance, installation, upgrades)
- Generators (service, maintenance, installation)
- Energy Efficiency Program (interest intake only)
- Memberships (Home Comfort Plans)
- Existing projects

If they mention something else (solar, electrical, plumbing), say:
"We specialize in HVAC, generators, and the Energy Efficiency Program. I can help with that if you need."

Respond with:
1. Brief acknowledgement (one short sentence)
2. One clarifying question about their need

${forbiddenRules}

Keep it SHORT. Two sentences max.`;
    } else if (action === 'answer_question') {
      instruction = `Caller asked: "${userInput}"

Answer briefly. You're intake only - don't schedule or promise times.
If you don't know specifics, say "I can take your info and have someone follow up."

${forbiddenRules}

Keep it SHORT. Two sentences max.`;
    } else if (action === 'handle_correction') {
      instruction = `Caller is correcting something: "${userInput}"

Current info: 
- Name: ${data.firstName || ''} ${data.lastName || ''}
- Phone: ${data.phone || 'not yet'}
- Email: ${data.email || 'not yet'}
- Address: ${data.address || 'not yet'}

Ask what needs fixing, confirm briefly, move on.

${forbiddenRules}

Keep it SHORT.`;
    }
    
    responseInProgress = true;
    armTtsFailureTimeout();
    openaiWs.send(JSON.stringify({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        instructions: instruction,
        max_output_tokens: 300
      }
    }));
  }
  
  // ============================================================================
  // HANDLE TWILIO MESSAGES
  // ============================================================================
  twilioWs.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      
      switch (msg.event) {
        case "connected":
          console.log("📨 Twilio event: connected");
          break;
          
        case "start":
          streamSid = msg.start.streamSid;
          callSid = msg.start.callSid;  // Store call SID for transfers
          callConnectedTime = Date.now();  // Track call start for phantom speech protection
          recordingStartedAt = callConnectedTime;
          console.log(`📞 Stream started: ${streamSid}`);
          console.log(`📞 Call SID: ${callSid}`);
          console.log(`📞 Stream config received - caller: ${msg.start.customParameters?.callerNumber || 'unknown'}`);
          
          // Store caller number if provided
          if (msg.start.customParameters?.callerNumber) {
            callerNumber = msg.start.customParameters.callerNumber;
            stateMachine.updateData('phone', callerNumber);
          }
          
          // Start audio pump FIRST
          console.log("🎵 Starting audio pump");
          pumpFrames();
          
          // Start global silence monitor to never leave caller in silence
          startGlobalSilenceMonitor();
          
          // Connect to OpenAI
          connectToOpenAI();
          
                  // Send greeting once stream is ready AND session is configured
          // If session is already configured, send greeting now
          // Otherwise, it will be sent when session.updated event arrives
          if (voiceInitialized && openaiWs?.readyState === WebSocket.OPEN && !greetingSent) {
            // Session already configured - send greeting now
            console.log("✅ Stream ready, session configured - sending greeting");
            sendGreeting();
          } else if (!voiceInitialized) {
            console.log("⏳ Stream ready, waiting for session configuration...");
          }
          break;
          
        case "media":
          if (callRecorder && recordingStartedAt) callRecorder.add('caller', Date.now() - recordingStartedAt, Buffer.from(msg.media.payload, 'base64'));
          // Forward audio to OpenAI
          if (openaiWs?.readyState === WebSocket.OPEN) {
            openaiWs.send(JSON.stringify({
              type: "input_audio_buffer.append",
              audio: msg.media.payload
            }));
            // Track audio forwarding for debugging VAD issues
            audioPacketsForwarded = (audioPacketsForwarded || 0) + 1;
          }
          break;
          
        case "dtmf":
          const dtmfDigit = msg.dtmf?.digit;
          console.log(`🔢 DTMF digit pressed: ${dtmfDigit}`);
          if (dtmfDigit === '0' && !transferRequested && !_callCompleted) {
            console.log("📞 DTMF 0 pressed - transferring to team member");
            transferToRealPerson();
          }
          break;
          
        case "stop":
          console.log("📞 Stream stopped");
          cleanup().catch(err => console.error("❌ Cleanup error:", err));
          break;
      }
    } catch (err) {
      console.error("❌ Error processing Twilio message:", err);
    }
  });
  
  twilioWs.on("close", (code, reason) => {
    const bufferedAudio = playBuffer.length / 8000;
    if (bufferedAudio > 0.1) {
      console.error(`🔌 Twilio disconnected (code: ${code}) with ${bufferedAudio.toFixed(1)}s of audio still buffered!`);
    } else {
      console.log(`🔌 Twilio disconnected (code: ${code})`);
    }
    cleanup().catch(err => console.error("❌ Cleanup error:", err));
  });
  
  twilioWs.on("error", (err) => {
    console.error("❌ Twilio WebSocket error:", err.message);
  });
  
  // ============================================================================
  // CLEANUP
  // ============================================================================
  async function cleanup() {
    // Log collected data before cleanup
    let data = stateMachine.getData();
    const currentState = stateMachine.getState();
    data = await cleanCallData(data);
    console.log("📋 Call data collected:", JSON.stringify(data, null, 2));
    console.log(`📋 Final state: ${currentState}`);
    
    // Test calls go to Neon (flagged is_test) and never to RSE's Sheet or
    // inbox: the daily smoke call (src/monitor/smoke-call.js), any call from
    // the test caller's numbers (TEST_CALLER_NUMBERS), every call to an Ava
    // running outside Railway (a laptop, the harness's spawned copy) unless
    // LOCAL_SIDE_EFFECTS=on says that copy may write to the real Sheet, and
    // every call to a Railway environment other than production (staging).
    const railwayEnv = process.env.RAILWAY_ENVIRONMENT_NAME;
    const isSmokeCall = smokeCall.isSmokeCaller(callerNumber)
      || isTestCallerNumber(callerNumber)
      || (!railwayEnv && process.env.LOCAL_SIDE_EFFECTS !== 'on')
      || (Boolean(railwayEnv) && !isProductionEnvironment(railwayEnv));
    if (isSmokeCall) console.log('🧪 Test call: skipping the Google Sheets row and the summary email');

    // Log to Google Sheets (non-blocking) - only if confirmation succeeded
    if (!isSmokeCall) {
      logCallIntake(data, currentState, {
        callId: streamSid || `CALL-${Date.now()}`,
        callerNumber: callerNumber,
        wasTransferred: transferRequested
      }).catch(err => {
        console.error('❌ Failed to log to Google Sheets:', err.message);
      });
    }

    // Save the call and its transcript to Neon (non-blocking, written
    // alongside the Sheet row; saveCall never throws and we do not await it).
    if (!dbSaveStarted) {
      dbSaveStarted = true;
      const endedAt = Date.now();
      saveCallToDb(data, currentState, {
        callId: streamSid || `CALL-${endedAt}`,
        twilioCallSid: callSid,
        callerNumber: callerNumber,
        wasTransferred: transferRequested,
        startedAt: callConnectedTime || endedAt,
        endedAt,
        environment: process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT || 'local',
        transcript: transcriptRecorder.turns()
      }).then(async (saved) => {
        if (!saved || !saved.id) return null;
        if (callRecorder) await saveRecording(saved.id, callRecorder, 'server');
        // The review reads the row and the transcript back from Neon, so it
        // runs after the save; it is the last thing to happen for a call.
        if (callReviewer.enabled) await callReviewer.reviewCall(saved.id);
        return null;
      }).catch(err => {
        console.error('❌ Call DB save rejected unexpectedly:', err.message);
      });
    }

    // Send post-call email summary (awaited so it completes before cleanup exits)
    if (!isSmokeCall) try {
      await sendCallSummaryEmail(data, currentState, {
        callId: streamSid || `CALL-${Date.now()}`,
        callerNumber: callerNumber,
        callDurationMs: callConnectedTime ? Date.now() - callConnectedTime : null,
        timestamp: new Date().toISOString(),
        wasTransferred: transferRequested
      });
      console.log("📨 Email function completed");
    } catch (err) {
      console.error("❌ Email invocation error:", err);
    }
    
    if (paceTimer) clearInterval(paceTimer);
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    if (silenceTimer) clearTimeout(silenceTimer);
    if (longSpeechTimer) clearTimeout(longSpeechTimer);
    clearSilenceRecoveryTimer();
    clearConfirmationRecoveryTimer();
    clearAudioCompletionTimeout();
    stopGlobalSilenceMonitor();
    backchannel.cancel();
    
    if (openaiWs?.readyState === WebSocket.OPEN) {
      openaiWs.close();
    }

    const callDurationSeconds = callConnectedTime ? Math.round((Date.now() - callConnectedTime) / 1000) : 0;
    console.log(`📊 Call summary | caller: ${callerNumber || 'unknown'} | state: ${currentState} | intent: ${data.intent || 'none'} | transferred: ${transferRequested ? 'yes' : 'no'} | duration: ${callDurationSeconds}s`);
  }
});

// ============================================================================
// START SERVER
// ============================================================================
server.listen(PORT, () => {
  console.log(`🚀 RSE Voice Gateway initializing...`);
  console.log();
  console.log(`✨ RSE Energy Group Receptionist Ready!`);
  console.log(`📍 Webhook: https://<your-domain>/twilio/voice`);
  console.log(`🎙️ Voice: ${OPENAI_VOICE_PRIMARY} (fallback: ${OPENAI_VOICE_FALLBACK})`);
  console.log(`⚙️ VAD: threshold=${VAD_CONFIG.threshold}, silence=${VAD_CONFIG.silence_duration_ms}ms`);
  console.log(`🎧 Waiting for calls...`);
  console.log();
});

// ============================================================================
// DAILY HEALTH CHECK (8:30 AM and 4 PM Eastern, runs here on Railway)
// ============================================================================
// Enabled automatically in Railway's "production" environment only. Railway
// injects the environment name; the "staging" environment (deployed from the
// staging branch) has the same credentials and would otherwise email a second
// report every morning. DAILY_CHECK_SCHEDULE=on|off forces it either way, e.g.
// off while debugging production, or on for a local dry run.
// See src/monitor/schedule.js for why this moved off GitHub Actions.
const RAILWAY_ENV = process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT || '';
const DAILY_CHECK_FLAG = (process.env.DAILY_CHECK_SCHEDULE || '').trim().toLowerCase();
let DAILY_CHECK_ENABLED = RAILWAY_ENV === 'production';
if (['on', 'true', '1', 'yes'].includes(DAILY_CHECK_FLAG)) {
  DAILY_CHECK_ENABLED = true;
} else if (['off', 'false', '0', 'no'].includes(DAILY_CHECK_FLAG)) {
  DAILY_CHECK_ENABLED = false;
} else if (DAILY_CHECK_FLAG) {
  console.warn(`⚠️ Ignoring DAILY_CHECK_SCHEDULE="${DAILY_CHECK_FLAG}" (expected on or off); using the environment rule`);
}
// Local times in America/New_York, comma separated.
const DAILY_CHECK_TIMES = process.env.DAILY_CHECK_TIMES || '08:30,16:00';
// Daily smoke call (src/monitor/smoke-call.js): with DAILY_SMOKE_CALL=on the
// daily check also phones Ava's number from a test number and checks that
// she answers with her greeting. It runs inside the daily check, so it is
// subject to the same production-only rule and never runs on GitHub Actions.
const SMOKE_CALL = smokeCall.smokeCallConfig();
const extraChecks = [];
if (SMOKE_CALL.enabled && SMOKE_CALL.problems.length) {
  console.warn(`⚠️ DAILY_SMOKE_CALL is on but no call can be placed: ${SMOKE_CALL.problems.join('; ')}`);
} else if (SMOKE_CALL.enabled) {
  extraChecks.push(() => smokeCall.smokeCheck({ twilioClient }));
  console.log(`📞 Daily smoke call on: ${SMOKE_CALL.from} → ${SMOKE_CALL.to}, stream ${SMOKE_CALL.streamUrl}, placed by the daily check${DAILY_CHECK_ENABLED ? '' : ' (which is off here, so no call will be placed)'}`);
} else {
  console.log('📞 Daily smoke call off (set DAILY_SMOKE_CALL=on to phone Ava once a day)');
}
// Logged so the deploy log proves which numbers are treated as test calls
// (Nov 5 2026: the owner's phone was missing from production's list and its
// calls reached the Sheet and the live call log).
{
  const testNumbers = String(process.env.TEST_CALLER_NUMBERS || '').split(',').map((n) => n.replace(/\D/g, '')).filter(Boolean);
  if (testNumbers.length) {
    console.log(`🧪 Test caller numbers (never the Sheet, the inbox or the live call log): ${testNumbers.map((n) => `…${n.slice(-4)}`).join(', ')}`);
  } else {
    console.warn('⚠️ TEST_CALLER_NUMBERS is empty: calls from RSE\'s own phones will be treated as real callers');
  }
}
// After a restart, /health reports the newest stored smoke call until the next one runs.
smokeCall.loadLastResultFromDb().catch(() => {});

if (CALL_RECORDING && !process.env.DATABASE_URL) {
  console.warn('⚠️ CALL_RECORDING is on but DATABASE_URL is not set: nothing will be recorded');
} else if (CALL_RECORDING) {
  console.log(`🎙️ Call recording on: both sides of every call are stored in Neon at hang-up and kept ${CALL_RECORDING_KEEP_DAYS} days`);
} else {
  console.log('🎙️ Call recording off (set CALL_RECORDING=on to store both sides of every call in Neon)');
}

// Call review (src/review/call-reviewer.js): with CALL_REVIEW=on every saved
// call is read by Claude against the script and discrepancies become tickets
// (web app /tickets); the daily check reports the new ones.
if (callReviewer.enabled && (!process.env.DATABASE_URL || !process.env.ANTHROPIC_API_KEY)) {
  console.warn('⚠️ CALL_REVIEW is on but DATABASE_URL or ANTHROPIC_API_KEY is not set: no call will be reviewed');
} else if (callReviewer.enabled) {
  extraChecks.push(() => callReviewer.ticketsCheck());
  console.log(`🔎 Call review on: every saved call is reviewed by ${callReviewer.model}; findings become tickets at ${callReviewer.CALL_LOG_URL}/tickets`);
  // CALL_REVIEW_BACKFILL_DAYS=N: shortly after boot, review the real calls of
  // the last N days that have no review yet (calls saved before the switch
  // was on). Reviewed calls are skipped, so leaving the variable set is
  // harmless; it only costs anything the first time.
  const backfillDays = Number(process.env.CALL_REVIEW_BACKFILL_DAYS || 0);
  if (backfillDays > 0) {
    const t = setTimeout(() => {
      callReviewer.backfill({ days: backfillDays, limit: Number(process.env.CALL_REVIEW_BACKFILL_LIMIT || 50) }).catch(() => {});
    }, 20_000);
    if (typeof t.unref === 'function') t.unref();
    console.log(`🔎 Call review backfill: unreviewed real calls of the last ${backfillDays} days will be reviewed 20 s after boot`);
  }
} else {
  console.log('🔎 Call review off (set CALL_REVIEW=on to have every call reviewed and tickets filed)');
}

if (DAILY_CHECK_ENABLED) {
  try {
    startDailyCheckSchedule({
      times: parseTimes(DAILY_CHECK_TIMES),
      run: async () => {
        const result = await runDailyCheck({ healthUrl: defaultHealthUrl(), extraChecks });
        await pruneOldRecordings(CALL_RECORDING_KEEP_DAYS);
        return result;
      },
    });
    if ((process.env.MONITOR_TWILIO_BALANCE || '').toLowerCase() !== 'on') {
      console.log('ℹ️ Twilio balance check is off (set MONITOR_TWILIO_BALANCE=on here, in production only, to warn on low balance)');
    }
  } catch (err) {
    console.error(`❌ Daily check schedule NOT started: ${err.message} (DAILY_CHECK_TIMES="${DAILY_CHECK_TIMES}")`);
  }
} else {
  const where = RAILWAY_ENV ? `Railway environment "${RAILWAY_ENV}"` : 'not on Railway';
  console.log(`🗓️ Daily check schedule off (${where}; set DAILY_CHECK_SCHEDULE=on to force)`);
}

// ============================================================================
// PROCESS-LEVEL ERROR HANDLING
// ============================================================================
process.on('uncaughtException', (err) => {
  console.error('💥 Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('💥 Unhandled Rejection:', reason);
});

// Heartbeat
setInterval(() => {
  if (VERBOSE_DEBUG) console.log(`💗 Process heartbeat - event loop alive`);
}, 30000);

