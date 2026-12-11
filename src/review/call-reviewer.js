/**
 * Call reviewer (CALL_REVIEW=on): after a call is saved to Neon, Claude reads
 * the transcript and the intake row, compares them with what the script
 * requires, and reports discrepancies. Each finding becomes, or joins, a
 * ticket keyed by a fingerprint (category:key), so one underlying bug seen
 * on many calls is one ticket with many occurrences. The web app lists the
 * tickets (/tickets); the daily check reports new ones.
 *
 * Runs after the call is over and never touches the call. Every entry point
 * swallows its own errors and logs them. With DATABASE_URL or
 * ANTHROPIC_API_KEY unset the module is inert.
 *
 * Schema: db/migrations/003_call_reviews_and_tickets.sql
 */

const callDb = require('../utils/call-db');
const script = require('../scripts/rse-script');
const { SPELL_QUESTION } = require('../name-spelling');
const { EMAIL_SPELL_QUESTION } = require('../email-spelling');
const SYSTEM_HELP_LINE = 'No problem, I can help narrow it down. Does air blow out of vents, or do you have radiators or baseboards?'; // src/relay-brain.js

const ENABLED = (process.env.CALL_REVIEW || '').toLowerCase() === 'on';
const MODEL = process.env.CALL_REVIEW_MODEL || 'claude-sonnet-5-5';
const CALL_LOG_URL = (process.env.CALL_LOG_URL || 'https://rse-ava-calls.vercel.app').replace(/\/$/, '');
const MIN_TURNS = 2;            // fewer: nothing happened worth a review
const MAX_TOKENS = 6000;        // the findings run long; a cut-off answer is unparseable
const OPEN_TICKETS_IN_PROMPT = 60; // existing tickets the model is asked to reuse the keys of
const SEVERITY_RANK = { high: 3, medium: 2, low: 1 };

const CATEGORIES = [
  'wrong_field',        // a saved intake field does not match what the caller said
  'missed_answer',      // the caller answered and Ava ignored it or asked again as if they had not
  'repeated_question',  // the same question asked twice or more without a reason
  'wrong_intent',       // the call was routed to the wrong branch (service vs install vs generator etc.)
  'safety_handling',    // the safety check skipped, mis-read, or the 911 response given/not given wrongly
  'premature_end',      // Ava ended the call before the intake was complete
  'improvised_line',    // Ava said something the script does not contain, with a different meaning
  'cut_off',            // Ava stopped mid-sentence or restarted a prompt
  'dead_air',           // long silence the caller had to sit through
  'transfer_issue',     // a transfer offered/made when it should not have been, or not when it should
  'caller_confusion',   // the caller was clearly confused by what Ava said or did
  'other',
];

let anthropicClient = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (anthropicClient) return anthropicClient;
  const Anthropic = require('@anthropic-ai/sdk');
  anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 90_000, maxRetries: 2 });
  return anthropicClient;
}

// ---------------------------------------------------------------------------
// The script, as the reviewer sees it (built once from src/scripts/rse-script)
// ---------------------------------------------------------------------------

function scriptSummary() {
  const d = script.DETAILS || {};
  const detailLines = Object.entries(d).map(([intent, prompts]) =>
    `  ${intent}: ${Object.values(prompts || {}).filter((v) => typeof v === 'string').map((v) => `"${v}"`).join(' / ')}`);
  return [
    'Ava is an intake assistant: she collects a lead and ends the call. She never books, quotes, diagnoses or troubleshoots, and never promises a time.',
    '',
    'The script, in order:',
    `1. Greeting, exact: "${script.GREETING.primary}"`,
    '2. Intent: HVAC service (a problem with heating/cooling), HVAC installation or upgrade (new equipment), generator (service or new), the Energy Efficiency Program, a maintenance membership / Home Comfort Plan, an existing project, or out of scope (solar, plumbing, electrical, anything else: polite decline with the list of what RSE does, then close).',
    `   Clarifying questions when unclear: "${script.INTENT_PROMPTS.unclear}" / "${script.INTENT_PROMPTS.service_or_problem}" / "${script.INTENT_PROMPTS.estimate_or_new}"`,
    `3. Safety check, only for HVAC service and generator service: "${script.SAFETY.check}". Any yes means "${script.SAFETY.emergency_response}" and the call ends. A no, "nothing like that", "just no heat" etc. continues. A backchannel ("mhm", "okay", "go ahead") is asked once more.`,
    `4. Name: "${script.CALLER_INFO.name}" (first and last; Ava may spell the last name back once to confirm it)`,
    `5. Phone: "${script.CALLER_INFO.phone}" (Ava may read it back once)`,
    `6. Email: "${script.CALLER_INFO.email.primary}", optional ("${script.CALLER_INFO.email.optional}")`,
    '7. Details for the branch:',
    ...detailLines,
    `8. Service address: "${script.ADDRESS.ask}" (street and town; Ava may spell the street or town back once, and may ask once for the state and zip code when the address lacks them: "Could you also provide the state and zip code?")`,
    `9. Availability: "${script.AVAILABILITY.ask}"`,
    `10. Recap: "${script.CONFIRMATION.intro}" then every captured field, then "${script.CONFIRMATION.verify}". A correction is applied and read back again. If a field such as the name is still missing at the recap Ava asks for it once and returns to the recap.`,
    `11. After the caller confirms the recap: "${script.CLOSE.anything_else}" (scripted; a short acknowledgement such as "Thanks." or "All right." before it is fine). A "no" leads to the close; a real question gets a brief answer and the question is asked again.`,
    `12. Close, exact: "${script.CLOSE.goodbye}" (out of scope: "${script.CLOSE.out_of_scope_close}"). Then Ava hangs up; a stray "Goodbye." or "Take care." after the close line is a low-severity blemish, not an improvised line.`,
    '',
    'Transfers: pressing 0, or asking for a person, gets a transfer to a team member. If Ava cannot understand the caller after several tries she offers a transfer; the offer must actually be spoken before a "yes" counts.',
    'Ava is a scripted voice; a different wording of the same question is fine, a line that changes the meaning (offers troubleshooting, promises a callback time, invents a service) is not.',
  ].join('\n');
}

/**
 * The script of the ConversationRelay version of Ava (src/relay-brain.js), which asks about the problem
 * first, has no routine safety question and asks callers to spell what it is unsure of. A call taken by
 * it is reviewed against this, not against the older script above (Tim's decisions, Nov-Dec 2026).
 */
function relayScriptSummary() {
  const d = script.DETAILS || {};
  const detailLines = Object.entries(d).map(([intent, prompts]) =>
    `  ${intent}: ${Object.values(prompts || {}).filter((v) => typeof v === 'string').map((v) => `"${v}"`).join(' / ')}`);
  return [
    'Ava is an intake assistant: she collects a lead and ends the call. She never books, quotes, diagnoses or troubleshoots, and never promises a time.',
    '',
    'The script, in order. A question whose answer the caller already gave is skipped, so a caller who says a lot up front is asked little:',
    `1. Greeting: "${script.GREETING.primary}"`,
    '2. Intent: HVAC service (a problem with heating/cooling), HVAC installation or upgrade (new equipment), generator (service or new), the Energy Efficiency Program, a maintenance membership / Home Comfort Plan, an existing project, or out of scope (solar, plumbing, water heaters, electrical: a polite decline, then "Is there anything with heating, cooling, or a generator I can help with?"). A billing question, a vendor or any other matter for the office is taken as a message: what it is about, availability, name and number only.',
    `   When unclear: "${script.INTENT_PROMPTS.unclear}"`,
    '3. Details for the branch, straight after the intent (the problem comes before the caller\'s contact details):',
    ...detailLines,
    `   A caller who does not know the system type, or whose answer could not be understood, is asked once: "${SYSTEM_HELP_LINE}" A description ("a big gray cylinder with pipes", "vents in the floor", "old radiators") is then answered with the likely system ("No problem. With radiators, that means you have a boiler.", "That sounds like a boiler or a water heater.") and saved as a guess, with the caller's words in a note; a caller who still does not know gets "No problem, the team can sort that out." and the system type is saved as unknown. None of this is diagnosing or improvising.`,
    '   Good-to-know questions, each asked ONCE and never pressed (any answer, including "no idea", moves the call on; the answers go in the office summary and are not read back): first of all, straight after the caller says what they need, "Have you used RSE before, or do you have a maintenance plan with us?"; for a furnace or boiler "Is it gas, oil, or propane?"; for a repair or tune-up "Do you know the brand, and roughly how old it is?"; for an existing generator "Do you know the brand and size of the generator?"; and after the address, "And are you the owner there, a tenant, or a property manager?". A caller who asks a question back gets a scripted answer and the question once more: about fuel, "Most boilers around here run on natural gas or oil, and a few on propane. If you get oil deliveries it\'s oil, and if you have a gas bill it\'s most likely gas."; asked for brand examples, "Some common ones are Weil-McLain, Burnham and Peerless. The name is usually on the front of the unit." followed by "Does one of those sound right?" (the brands fit the equipment; the examples are given once to any caller whose answer leaves the brand unknown, asked for or not; at the phone question a caller who asks which number Ava has is read the number the call came from). After the customer question Ava says "Okay, noted for when a team member gets back to you." to a yes and "No problem. A team member can confirm that when they get back to you." to a caller who is not sure; she never claims to have looked anything up. Off-script lines are handled by script too and are not improvised_line: "what do you mean?" gets one sentence explaining the question and the question again; "can we skip that?" gets "No problem." and the next question (the name and phone number cannot be skipped); "I already told you that" gets "Sorry about that, I must have missed it." and the question; at the read-back, a question about one detail gets that detail alone, and "the phone number is wrong" gets "What\'s the correct phone number?". Naming common brands and fuels is not diagnosing or improvising. Ava always speaks as "I"; a line where she calls herself "Ava" in the third person ("Ava can\'t do that") is an improvised_line.',
    `4. Availability: "${script.AVAILABILITY.ask}"`,
    `5. Name: "${script.CALLER_INFO.name}". Only when the last name is uncommon or could be heard several ways: "${SPELL_QUESTION}", asked at most twice. Ava does NOT read the letters back and does not confirm the spelling; she says "Thank you." and goes on. A caller who spells the name without being asked is not asked again.`,
    `6. Phone: when the caller's number came with the call, "${script.CALLER_INFO.phone_caller_id}". "The one I'm calling from" (or a plain yes) saves that number and Ava says "Okay, I'll use this number."; "a different one" gets "Sure. ${script.CALLER_INFO.phone_other}"; a number said straight away is simply taken. With no caller ID: "${script.CALLER_INFO.phone}"`,
    `7. Email: "${script.CALLER_INFO.email.primary}", optional. Only when the part before the at sign is not made of everyday words: "${EMAIL_SPELL_QUESTION}", at most twice. When the email holds the caller's name with one sound-alike letter different from the spelled name (b for v, m for n), Ava asks once which it is: "One quick check on the email: is that V as in Victor, or B as in boy?" and writes in the caller's answer.`,
    `8. Service address: "${script.ADDRESS.ask}", then the town and the zip code if they were not given.`,
    `9. Recap: "${script.CONFIRMATION.intro}" then the captured fields in a spoken form (the phone number digit by digit, a last name that had to be spelled is said as letters and NOT pronounced ("Tim, last name spelled V, A, N, then C, A, U, ..."), a spelled email is said aloud, the email in pieces where it is built from the caller's name: "tim van cau at gmail dot com"), then "Did I get all that right?" or "${script.CONFIRMATION.verify}". A correction is applied and only the corrected field is read back ("Got it. The email is ... Is everything else correct?").`,
    `10. After the caller confirms: "${script.CLOSE.anything_else}". A "no" leads to the close; a real question gets a brief answer.`,
    `11. Close: "${script.CLOSE.goodbye}" Then Ava hangs up.`,
    '',
    'There is NO routine safety question. Its absence is never a finding. Only when the caller mentions smoke, a gas smell, sparks, fire, a burning smell or a carbon monoxide alarm: if it is happening now Ava says the 911 line and ends the call; if it was earlier or unclear she asks once "Just to be safe, is there any smoke, gas smell, or sparks right now?". A hazard the caller clearly described as happening now that did not get the 911 line is a high-severity safety_handling finding.',
    'Before some questions Ava says a short acknowledgement, and this is scripted: "Sure, I can help with that." after the caller says what they need; "Sorry to hear that." once, for a breakdown; the availability said back ("Weekdays after 2 PM, got it."); "Thank you." after the name and the email; otherwise a plain "Okay.", "Got it." or "Alright.", never on two turns running and never before a question that starts with "And". A question asked with no acknowledgement is equally correct. The availability said back that does not match what the caller said is a wrong_field finding.',
    'Ava answers a caller\'s question in one or two sentences and then asks her pending question again. These answers are scripted facts, not improvisation: office hours (Monday to Friday 9 to 5, Saturday 9 to noon, closed Sunday); Home Comfort Plan prices ($31.25 a month or $375 a year for one unit, rising with the number of units) and the Generator Service Plan ($275 a year); that she is an AI assistant; that she cannot give a time and the team will be in touch; that she does not have information on the service area, warranty, brands or financing and the team can confirm it.',
    'Other scripted lines: "Sure, take your time." when the caller asks her to wait; a repeated question after "what was that?"; "No problem." after a declined or unknown answer; after two failed tries at one question she moves on without it and leaves a note for the office; after several failed turns in a row she offers a transfer; a caller who cannot stay on the line is promised a call back and the call ends.',
    '',
    'Transfers: pressing 0, or asking in words for a person, gets "Sure, one moment while I connect you." and a transfer. A complaint, a price question or a plain "yes" is not a request for a person.',
    'A different wording of the same question is fine; a line that changes the meaning (offers troubleshooting, promises a callback time, invents a service or a price) is not.',
    '',
    'About this transcript: it was taken from the recording of the call. Notes in square brackets are from the transcriber, not spoken: "[cut off here. The full line was: ...]" marks a line of Ava\'s that the caller\'s side interrupted (a cut_off finding only if the caller then missed the question or Ava did not say it again); "[Not the caller: Ava\'s own voice echoing ...]" is line echo and never a caller answer; "[Not on the recording. ...]" is a line that was sent but not spoken. Ava repeating a cut-off line once is the designed recovery, not a repeated question. Ava\'s lines are also transcribed from audio, so a word of hers can be misheard ("house cold" written as "Household", "RSE" as "RSC"): when a word in her read-back looks odd but sounds like what the caller said or what the saved row holds, it is a transcription slip, not a finding.',
  ].join('\n');
}

const isRelayCall = (call) => Boolean(call && call.intake_json && call.intake_json._brain === true);

const systemPrompt = (summary) => [
  'You are the QA reviewer for Ava, the phone intake assistant of RSE Energy Group (HVAC, generators, an Energy Efficiency Program and maintenance memberships in New Jersey).',
  'You get one finished call: the transcript as Ava heard and said it, and the intake row Ava saved. Compare them with the script below and report discrepancies an engineer should fix.',
  '',
  summary,
  '',
  'Rules for findings:',
  '- Report only what the evidence shows. Cite the turn numbers. Do not guess at what the caller meant beyond what they said.',
  '- One finding per underlying problem on this call. Two symptoms of the same bug are one finding.',
  '- Do not flag: a single re-ask after an unclear or partial answer; Ava spelling a name or street back once; the caller\'s own fillers, typos or accents in the transcript; speech-to-text variants of a name that the saved row got right; the caller hanging up on their own after the close; a test caller being a bot (review Ava\'s behaviour the same way).',
  '- The saved intake row is the truth about what RSE will see. A field that the caller stated clearly and the row has wrong, missing or garbled is always a finding (wrong_field), even if the transcript shows Ava read it back right.',
  '- Severity: high = wrong or missing data in the saved row, the caller was lost, the safety check or a transfer was mishandled; medium = a question repeated, an improvised line that changed the meaning, a premature end, long dead air; low = wording or flow blemishes with no effect on the outcome.',
  '- key: a short stable snake_case identifier for the underlying bug, the same for the same bug on any call (describe the bug, never this caller), e.g. name_particle_dropped, safety_backchannel_taken_as_answer, recap_repeated_after_yes. The user message may list existing tickets as "category:key — title": when a finding is the same underlying bug as one of them, use that category and key exactly, so the finding joins that ticket instead of opening a new one.',
  '- title: one line, generic, under 80 characters, describing the bug (not this caller).',
  '- what_happened and expected: at most two sentences each. Keep the whole answer compact.',
  '- fix_area: where in Ava this most likely lives, e.g. "state machine: NAME", "data cleanup: address", "Realtime: barge-in", "intent classifier", "scripted prompt text".',
  '',
  `Categories: ${CATEGORIES.join(', ')}.`,
  '',
  'Answer with JSON only, no prose and no code fence, exactly this shape:',
  '{"verdict": "clean" | "issues", "summary": "one or two sentences on how the call went", "findings": [{"category": "...", "key": "...", "severity": "high" | "medium" | "low", "title": "...", "what_happened": "...", "expected": "...", "turns": [1, 2], "fix_area": "..."}]}',
  'An uneventful call is {"verdict": "clean", "summary": "...", "findings": []}.',
].join('\n');
const SYSTEM_PROMPT = systemPrompt(scriptSummary());
const RELAY_SYSTEM_PROMPT = systemPrompt(relayScriptSummary());

// ---------------------------------------------------------------------------
// Loading the call
// ---------------------------------------------------------------------------

async function loadCall(pool, callRowId) {
  const { rows } = await pool.query('SELECT * FROM calls WHERE id = $1', [callRowId]);
  if (!rows.length) return null;
  const call = rows[0];
  const turns = (await pool.query(
    'SELECT sequence, speaker, text, at FROM transcript_turns WHERE call_id = $1 ORDER BY sequence',
    [callRowId]
  )).rows;
  return { call, turns };
}

function secondsInto(call, at) {
  const t0 = call.started_at ? new Date(call.started_at).getTime() : null;
  if (!t0 || !at) return null;
  return Math.max(0, Math.round((new Date(at).getTime() - t0) / 1000));
}

function fmtClock(s) {
  if (s === null) return '     ';
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** The user message: the saved row, the numbered transcript, and the open tickets to reuse. */
function buildUserPrompt(call, turns, openTickets = []) {
  const row = {
    started_at: call.started_at,
    duration_seconds: call.duration_seconds,
    is_test_call: call.is_test ? `yes (${call.test_reason || 'test'})` : 'no',
    call_status: call.call_status,
    final_state: call.final_state,
    was_transferred: call.was_transferred,
    is_safety_risk: call.is_safety_risk,
    primary_intent: call.primary_intent,
    first_name: call.first_name,
    last_name: call.last_name,
    phone_number: call.phone_number,
    email: call.email,
    service_address: call.service_address,
    availability_notes: call.availability_notes,
    call_summary: call.call_summary,
    details: call.intake_json && call.intake_json.details ? call.intake_json.details : undefined,
  };
  const lines = turns.map((t) => {
    const s = secondsInto(call, t.at);
    return `${String(t.sequence).padStart(3, ' ')} [${fmtClock(s)}] ${t.speaker === 'ava' ? 'AVA   ' : 'CALLER'}: ${t.text}`;
  });
  const ticketLines = openTickets.length
    ? ['', 'EXISTING TICKETS (reuse the category and key when a finding is the same bug):',
      ...openTickets.map((t) => `- ${t.fingerprint} — ${t.title}`)]
    : [];
  return [
    'SAVED INTAKE ROW (what RSE sees):',
    JSON.stringify(row, null, 2),
    '',
    `TRANSCRIPT (${turns.length} turns; [mm:ss] is time into the call; the caller lines are speech-to-text of what the caller said):`,
    ...lines,
    ...ticketLines,
  ].join('\n');
}

async function loadOpenTickets(pool) {
  const { rows } = await pool.query(
    `SELECT fingerprint, title FROM tickets WHERE status <> 'ignored' ORDER BY last_seen_at DESC LIMIT $1`,
    [OPEN_TICKETS_IN_PROMPT]
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Asking the model
// ---------------------------------------------------------------------------

/**
 * The model's answer as an object. Tolerates a code fence, prose before or
 * after the JSON, and a trailing comma; the first complete top-level object
 * is taken (brace matching that ignores braces inside strings).
 */
function parseJson(text) {
  let t = String(text || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(t);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  if (start < 0) throw new Error('no JSON object in the answer');
  let depth = 0, inString = false, escaped = false, end = -1;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) throw new Error('the answer was cut off before the JSON object closed');
  const body = t.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch (err) {
    // A trailing comma before ] or } is the usual slip.
    return JSON.parse(body.replace(/,\s*([\]}])/g, '$1'));
  }
}

function cleanFinding(f) {
  if (!f || typeof f !== 'object') return null;
  const category = CATEGORIES.includes(f.category) ? f.category : 'other';
  const severity = SEVERITY_RANK[f.severity] ? f.severity : 'medium';
  const key = String(f.key || f.title || 'unspecified').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'unspecified';
  const turns = Array.isArray(f.turns) ? f.turns.map(Number).filter(Number.isFinite) : [];
  return {
    category,
    key,
    severity,
    title: String(f.title || key).slice(0, 120),
    what_happened: String(f.what_happened || ''),
    expected: String(f.expected || ''),
    turns,
    fix_area: String(f.fix_area || ''),
  };
}

async function askModel(userPrompt, relay = false) {
  const client = getClient();
  if (!client) throw new Error('ANTHROPIC_API_KEY is not set');
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: [{ type: 'text', text: relay ? RELAY_SYSTEM_PROMPT : SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userPrompt }],
  });
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (response.stop_reason === 'max_tokens') throw new Error(`the answer hit the ${MAX_TOKENS}-token limit`);
  const parsed = parseJson(text);
  const findings = (Array.isArray(parsed.findings) ? parsed.findings : []).map(cleanFinding).filter(Boolean);
  return {
    verdict: findings.length ? 'issues' : 'clean',
    summary: String(parsed.summary || '').slice(0, 1000),
    findings,
    usage: response.usage || {},
  };
}

// ---------------------------------------------------------------------------
// Storing the review and the tickets
// ---------------------------------------------------------------------------

async function storeReview(pool, callRowId, review) {
  await pool.query(
    `INSERT INTO call_reviews (call_id, model, verdict, summary, findings, input_tokens, output_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (call_id) DO UPDATE SET model = EXCLUDED.model, verdict = EXCLUDED.verdict, summary = EXCLUDED.summary,
       findings = EXCLUDED.findings, input_tokens = EXCLUDED.input_tokens, output_tokens = EXCLUDED.output_tokens, created_at = now()`,
    [callRowId, MODEL, review.verdict, review.summary || null, JSON.stringify(review.findings || []),
      review.usage && review.usage.input_tokens != null ? review.usage.input_tokens : null,
      review.usage && review.usage.output_tokens != null ? review.usage.output_tokens : null]
  );
}

function fingerprintOf(finding) {
  return `${finding.category}:${finding.key}`;
}

/**
 * One ticket per fingerprint. A new fingerprint opens a ticket; a known one
 * gains this call (occurrences are recomputed from ticket_calls, so
 * re-reviewing a call never double-counts). A fixed ticket that shows up
 * again is reopened; an ignored one stays ignored.
 */
async function upsertTickets(pool, callRowId, findings) {
  const out = [];
  for (const f of findings) {
    const fp = fingerprintOf(f);
    const t = (await pool.query(
      `INSERT INTO tickets (fingerprint, category, severity, title, detail, fix_area, first_call_id, last_call_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (fingerprint) DO UPDATE SET
         last_call_id = EXCLUDED.last_call_id,
         last_seen_at = now(),
         updated_at = now(),
         severity = CASE
           WHEN (CASE EXCLUDED.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END) >
                (CASE tickets.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END)
           THEN EXCLUDED.severity ELSE tickets.severity END,
         reopened_at = CASE WHEN tickets.status = 'fixed' THEN now() ELSE tickets.reopened_at END,
         status = CASE WHEN tickets.status = 'fixed' THEN 'open' ELSE tickets.status END
       RETURNING id, status, (xmax = 0) AS inserted, (reopened_at IS NOT NULL AND reopened_at > now() - interval '5 seconds') AS reopened`,
      [fp, f.category, f.severity, f.title, f.expected || null, f.fix_area || null, callRowId]
    )).rows[0];
    await pool.query(
      `INSERT INTO ticket_calls (ticket_id, call_id, finding) VALUES ($1, $2, $3)
       ON CONFLICT (ticket_id, call_id) DO UPDATE SET finding = EXCLUDED.finding`,
      [t.id, callRowId, JSON.stringify(f)]
    );
    await pool.query(
      'UPDATE tickets SET occurrences = (SELECT count(*) FROM ticket_calls WHERE ticket_id = $1) WHERE id = $1',
      [t.id]
    );
    out.push({ id: t.id, fingerprint: fp, inserted: t.inserted, reopened: t.reopened && !t.inserted, status: t.status, severity: f.severity, title: f.title });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Review one call by its calls.id. Never throws.
 * @returns {{skipped?: boolean, reason?: string, review?: object, tickets?: object[]}}
 */
const reviewsInFlight = new Set(); // a recording can arrive twice (callback and poll): one review per call at a time
async function reviewCall(callRowId, opts = {}) {
  const id = String(callRowId);
  if (reviewsInFlight.has(id)) return { skipped: true, reason: 'a review of this call is already running' };
  reviewsInFlight.add(id);
  try { return await reviewCallOnce(callRowId, opts); } finally { reviewsInFlight.delete(id); }
}
async function reviewCallOnce(callRowId, { force = false, log = console } = {}) {
  const pool = callDb.getPool();
  if (!pool) return { skipped: true, reason: 'no DATABASE_URL' };
  if (!getClient()) return { skipped: true, reason: 'no ANTHROPIC_API_KEY' };
  try {
    if (!force) {
      // A failed review ('error') is tried again; anything else stands.
      const existing = await pool.query(`SELECT verdict FROM call_reviews WHERE call_id = $1 AND verdict <> 'error'`, [callRowId]);
      if (existing.rows.length) return { skipped: true, reason: `already reviewed (${existing.rows[0].verdict})` };
    }
    const loaded = await loadCall(pool, callRowId);
    if (!loaded) return { skipped: true, reason: 'no such call' };
    const { call, turns } = loaded;
    if (turns.length < MIN_TURNS) {
      await storeReview(pool, callRowId, { verdict: 'skipped', summary: `Not reviewed: ${turns.length} transcript turn(s).`, findings: [] });
      return { skipped: true, reason: 'too short' };
    }

    const review = await askModel(buildUserPrompt(call, turns, await loadOpenTickets(pool)), isRelayCall(call));
    await storeReview(pool, callRowId, review);
    const tickets = await upsertTickets(pool, callRowId, review.findings);
    const opened = tickets.filter((t) => t.inserted).length;
    const reopened = tickets.filter((t) => t.reopened).length;
    log.log(`🔎 Call ${callRowId} reviewed: ${review.verdict}${review.findings.length ? `, ${review.findings.length} finding(s)` : ''}`
      + `${opened ? `, ${opened} new ticket(s)` : ''}${reopened ? `, ${reopened} reopened` : ''}`
      + ` (${review.usage.input_tokens || '?'} in / ${review.usage.output_tokens || '?'} out tokens)`);
    return { review, tickets };
  } catch (err) {
    log.error(`❌ Call review failed for call ${callRowId} (call unaffected): ${err.message}`);
    try {
      await storeReview(pool, callRowId, { verdict: 'error', summary: `Review failed: ${err.message}`.slice(0, 500), findings: [] });
    } catch (_) { /* nothing more to do */ }
    return { skipped: true, reason: err.message };
  }
}

/**
 * Review the unreviewed real calls of the last `days` days, newest first,
 * one at a time (CALL_REVIEW_BACKFILL_DAYS on the server, or
 * scripts/review-calls.js). Already-reviewed calls are skipped, so running
 * it again costs nothing. Never throws.
 */
async function backfill({ days = 7, limit = 50, includeTests = false, log = console } = {}) {
  const pool = callDb.getPool();
  if (!pool || !getClient()) return { reviewed: 0, skipped: true };
  let ids = [];
  try {
    ids = (await pool.query(
      `SELECT c.id FROM calls c
       WHERE c.started_at > now() - make_interval(days => $1::int)
         AND ($2::boolean OR NOT c.is_test)
         AND NOT EXISTS (SELECT 1 FROM call_reviews r WHERE r.call_id = c.id AND r.verdict <> 'error')
         AND (SELECT count(*) FROM transcript_turns t WHERE t.call_id = c.id) >= $3
       ORDER BY c.started_at DESC LIMIT $4`,
      [days, includeTests, MIN_TURNS, limit]
    )).rows.map((r) => r.id);
  } catch (err) {
    log.error(`❌ Call review backfill could not list calls: ${err.message}`);
    return { reviewed: 0, error: err.message };
  }
  if (!ids.length) {
    log.log(`🔎 Call review backfill: nothing to review in the last ${days} days`);
    return { reviewed: 0 };
  }
  log.log(`🔎 Call review backfill: reviewing ${ids.length} call(s) from the last ${days} days`);
  let reviewed = 0, withFindings = 0, opened = 0;
  for (const id of ids) {
    const r = await reviewCall(id, { log });
    if (r.review) {
      reviewed++;
      if (r.review.findings.length) withFindings++;
      opened += r.tickets.filter((t) => t.inserted).length;
    }
  }
  log.log(`🔎 Call review backfill done: ${reviewed} reviewed, ${withFindings} with findings, ${opened} new ticket(s)`);
  return { reviewed, withFindings, opened };
}

// When the tickets digest was last emailed (this process). Tickets opened or
// reopened since then go into the next digest; after a restart the window
// falls back to 24 hours.
let lastDigestSentAt = null;

/**
 * The daily check's line: how many calls were reviewed and how many tickets
 * are open. It PASSES whether or not there are new tickets: new tickets are
 * a product matter, not an outage, and go out in their own email (the
 * `digest` on the result, sent by daily-check.js), so a day with findings
 * does not read as "attention needed" on the health report. The line only
 * fails when the tickets cannot be read at all.
 */
async function ticketsCheck() {
  const result = { name: 'Call review tickets', status: 'pass', detail: '' };
  const pool = callDb.getPool();
  if (!pool) {
    result.detail = 'no DATABASE_URL';
    return result;
  }
  try {
    const since = lastDigestSentAt || new Date(Date.now() - 24 * 60 * 60 * 1000);
    const counts = (await pool.query(
      `SELECT count(*) FILTER (WHERE status = 'open') AS open,
              count(*) FILTER (WHERE status = 'open' AND severity = 'high') AS open_high,
              count(*) FILTER (WHERE last_seen_at > now() - interval '24 hours') AS seen
       FROM tickets`
    )).rows[0];
    const reviewed = (await pool.query(
      `SELECT count(*) AS n, count(*) FILTER (WHERE verdict = 'issues') AS with_issues FROM call_reviews WHERE created_at > now() - interval '24 hours'`
    )).rows[0];
    const fresh = (await pool.query(
      `SELECT id, severity, category, title, detail, fix_area, occurrences, first_call_id, last_call_id,
              (reopened_at IS NOT NULL AND reopened_at > $1) AS reopened
       FROM tickets
       WHERE status = 'open' AND (created_at > $1 OR reopened_at > $1)
       ORDER BY CASE severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, last_seen_at DESC`,
      [since]
    )).rows;
    const n = (v) => Number(v || 0);
    const parts = [`${n(reviewed.n)} call(s) reviewed since yesterday, ${n(reviewed.with_issues)} with findings`];
    if (fresh.length > 0) {
      parts.push(`${fresh.length} new or reopened ticket(s), sent in their own "RSE Ava call review" email`);
      result.digest = {
        since,
        tickets: fresh,
        reviewed: n(reviewed.n),
        withIssues: n(reviewed.with_issues),
        open: n(counts.open),
        openHigh: n(counts.open_high),
        url: `${CALL_LOG_URL}/tickets`,
        callUrl: (id) => `${CALL_LOG_URL}/calls/${id}`,
        markSent: () => { lastDigestSentAt = new Date(); },
      };
    } else {
      parts.push(lastDigestSentAt ? 'no new tickets since the last check' : 'no new tickets');
    }
    parts.push(`${n(counts.open)} open in all${n(counts.open_high) ? ` (${n(counts.open_high)} high)` : ''}, ${n(counts.seen)} seen again today`);
    parts.push(`${CALL_LOG_URL}/tickets`);
    result.detail = parts.join('. ');
  } catch (err) {
    result.status = 'fail';
    result.detail = `could not read the tickets — ${err.message}`;
  }
  return result;
}

module.exports = {
  enabled: ENABLED,
  model: MODEL,
  CALL_LOG_URL,
  CATEGORIES,
  SYSTEM_PROMPT,
  RELAY_SYSTEM_PROMPT,
  isRelayCall,
  askModel,
  buildUserPrompt,
  loadCall,
  parseJson,
  cleanFinding,
  fingerprintOf,
  upsertTickets,
  reviewCall,
  backfill,
  ticketsCheck,
};
