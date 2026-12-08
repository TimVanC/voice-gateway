/**
 * Recordings for calls whose audio never passes through this server
 * (Twilio ConversationRelay, src/relay.js): Twilio records the call on
 * request, tells us when the file is ready (recordingStatusCallback), and we
 * pull the dual-channel WAV, split it into the two 8 kHz mu-law tracks the
 * `recordings` table holds, and store it against the call row, so the web app
 * plays it exactly like a media-stream recording.
 *
 * Twilio's WAV: RIFF, 16-bit PCM, 8 kHz, two channels when fetched with
 * RequestedChannels=2. Which channel is the caller is decided by listening:
 * Ava speaks first (the greeting), so the channel with more energy in the
 * first seconds is hers.
 */

const { pcm16ToMuLaw, muLawToPcm16 } = require('../g711');
const callDb = require('./call-db');
const { transcribeAndStore } = require('./recording-transcript');

const { findCallRowIdBySid, saveRecordingTracks } = callDb;

/** Ask Twilio to record a live call, both legs on their own channel. */
async function startCallRecording({ twilioClient, callSid, statusCallbackUrl }) {
  if (!twilioClient || !callSid) return null;
  const rec = await twilioClient.calls(callSid).recordings.create({
    recordingChannels: 'dual',
    recordingStatusCallback: statusCallbackUrl,
    recordingStatusCallbackEvent: ['completed'],
    recordingStatusCallbackMethod: 'POST',
  });
  return rec && rec.sid;
}

/** Parse a RIFF/WAVE buffer with 16-bit PCM; returns { sampleRate, channels: Int16Array[] }. */
function parseWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    else if (id === 'data') { data = buf.subarray(body, Math.min(buf.length, body + size)); break; }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV without fmt or data chunk');
  const nCh = fmt.channels;
  let samples;
  if (fmt.format === 1 && fmt.bits === 16) {
    samples = new Int16Array(data.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
  } else if (fmt.format === 7 && fmt.bits === 8) { // mu-law
    samples = muLawToPcm16(data);
  } else {
    throw new Error(`unsupported WAV format ${fmt.format}/${fmt.bits}-bit`);
  }
  const frames = Math.floor(samples.length / nCh);
  const channels = [];
  for (let c = 0; c < nCh; c++) {
    const ch = new Int16Array(frames);
    for (let i = 0; i < frames; i++) ch[i] = samples[i * nCh + c];
    channels.push(ch);
  }
  return { sampleRate: fmt.sampleRate, channels };
}

function energy(ch, from, to) {
  let s = 0;
  const end = Math.min(to, ch.length);
  for (let i = from; i < end; i++) s += ch[i] * ch[i];
  return s;
}

/** Simple decimation to 8 kHz when Twilio returns a higher rate (it normally returns 8 kHz). */
function to8k(ch, sampleRate) {
  if (sampleRate === 8000) return ch;
  const step = sampleRate / 8000;
  const out = new Int16Array(Math.floor(ch.length / step));
  for (let i = 0; i < out.length; i++) out[i] = ch[Math.floor(i * step)];
  return out;
}

/**
 * Download Twilio's recording and store it against the call. Returns what
 * happened; never throws (the caller logs).
 */
async function ingestTwilioRecording({ recordingUrl, callSid, accountSid, authToken, source = 'twilio', fetchImpl = fetch, retries = 6 }) {
  if (!recordingUrl || !callSid) return { ok: false, reason: 'missing recordingUrl or callSid' };
  let callRowId = null;
  for (let i = 0; i < retries && !callRowId; i++) {
    callRowId = await findCallRowIdBySid(callSid);
    if (!callRowId) await new Promise((r) => setTimeout(r, 2000)); // the call row is written at hang-up; Twilio can be quicker
  }
  if (!callRowId) return { ok: false, reason: `no call row for ${callSid}` };
  const url = `${recordingUrl}.wav?RequestedChannels=2`;
  const res = await fetchImpl(url, { headers: { Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}` } });
  if (!res.ok) return { ok: false, reason: `download ${res.status}` };
  const wav = Buffer.from(await res.arrayBuffer());
  const { sampleRate, channels } = parseWav(wav);
  const tracks = channels.map((c) => to8k(c, sampleRate));
  let caller = tracks[0];
  let ava = tracks[1] || tracks[0];
  if (tracks.length >= 2) {
    // Ava greets first: the channel with more energy in the first 6 s is hers.
    const first = 8000 * 6;
    if (energy(tracks[0], 0, first) > energy(tracks[1], 0, first)) { ava = tracks[0]; caller = tracks[1]; }
  }
  const saved = await saveRecordingTracks(callRowId, { caller: pcm16ToMuLaw(caller), ava: pcm16ToMuLaw(ava) }, source);
  // The transcript is then taken from the recording itself: what was on the line, not what was meant to be.
  if (saved && saved.success) {
    // The review (CALL_REVIEW=on) reads the transcript back from Neon, so it runs once the transcript
    // from the recording is in place, or has failed. A call already reviewed is skipped.
    const review = () => {
      const reviewer = require('../review/call-reviewer');
      if (reviewer.enabled) reviewer.reviewCall(callRowId).catch(() => {});
    };
    transcribeAndStore(callRowId, { caller, ava }, callDb)
      .then((r) => console.log(r.ok ? `📝 Transcript of call ${callRowId} taken from the recording (${r.turns} turns, ${r.echoes} echo(es) of Ava on the caller's line)` : `📝 Transcript of call ${callRowId} left as the server kept it (${r.reason})`))
      .catch((err) => console.error(`❌ Recording transcript failed for call ${callRowId}: ${err.message}`))
      .then(review);
  }
  return { ok: Boolean(saved && saved.success), callRowId, seconds: Math.round(caller.length / 8000), saved };
}

/**
 * No callback came (or it went to the wrong host): ask Twilio for the call's
 * recordings and ingest the completed one. Polls a few times, since the file
 * is finalised shortly after hang-up. Never throws.
 */
async function ingestCallRecordingsByPolling({ twilioClient, callSid, accountSid, authToken, source = 'twilio', attempts = 6, delayMs = 10000 }) {
  if (!twilioClient || !callSid) return { ok: false, reason: 'no client or call sid' };
  for (let i = 0; i < attempts; i++) {
    try {
      const list = await twilioClient.recordings.list({ callSid, limit: 5 });
      const done = list.find((r) => r.status === 'completed');
      if (done) {
        const recordingUrl = `https://api.twilio.com${done.uri.replace(/\.json$/, '')}`;
        return await ingestTwilioRecording({ recordingUrl, callSid, accountSid, authToken, source });
      }
    } catch (err) {
      console.error(`❌ Recording poll failed for ${callSid}: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return { ok: false, reason: 'no completed recording after polling' };
}

module.exports = { startCallRecording, ingestTwilioRecording, ingestCallRecordingsByPolling, parseWav };
