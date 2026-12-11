#!/usr/bin/env node
/**
 * Curveball test for the relay brain.
 *
 * The 125 simulated callers mostly answer what they are asked. Real callers do not: at any question they may ask
 * "what number do you have?", "why do you need that?", "can we skip it?", change an earlier answer, or ask for
 * something Ava cannot do. This script walks a normal call up to each question Ava asks, throws one off-script
 * line at it, and has a second model judge whether Ava dealt with the line or carried on as if nothing was said.
 *
 *   node scripts/test-caller/relay-curveballs.js                    every question x every curveball
 *   node scripts/test-caller/relay-curveballs.js --only phone,recap only these questions
 *   node scripts/test-caller/relay-curveballs.js --concurrency 8
 *
 * Text only: nothing is spoken, no phone call is placed, nothing is written to Neon or the Sheet.
 * Needs OPENAI_API_KEY (judge) and whatever key the turn reader uses.
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ quiet: true, path: path.join(__dirname, '..', '..', '.env') });
delete process.env.DATABASE_URL;
process.env.RELAY_BRAIN_WARM = 'off';

const { createRelayBrain } = require('../../src/relay-brain');
const { createExtractor } = require('../../src/pipeline/extractor');
const OpenAI = require('openai');

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const ONLY = arg('only', '') ? arg('only', '').split(',') : null;
const CONCURRENCY = Number(arg('concurrency', '6'));
const CALLER = '+19735550100';

// The questions Ava asks, how to recognise each, and a plain answer that moves the call on.
const QUESTIONS = [
  { key: 'customer', re: /used RSE before/i, answer: 'No, first time.' },
  { key: 'system', re: /what type of system/i, answer: "It's a boiler." },
  { key: 'symptoms', re: /symptoms|what('s| is) (it|the system) doing|what's going on/i, answer: "It's not putting out any heat." },
  { key: 'start', re: /when did (this|it) start/i, answer: 'Two days ago.' },
  { key: 'severity', re: /completely out|still running/i, answer: 'Completely out.' },
  { key: 'fuel', re: /gas, oil, or propane/i, answer: 'Oil.' },
  { key: 'brand', re: /do you know the brand/i, answer: "It's a Burnham, about ten years old." },
  { key: 'brand_check', re: /one of those sound right/i, answer: 'No.' },
  { key: 'availability', re: /days and times/i, answer: 'Weekday mornings.' },
  { key: 'name', re: /first and last name/i, answer: 'Dana Miller.' },
  { key: 'spelling', re: /spell your last name/i, answer: 'M, I, L, L, E, R.' },
  { key: 'phone', re: /best phone number/i, answer: 'Yes, this one.' },
  { key: 'email', re: /best email/i, answer: 'dana.miller@gmail.com' },
  { key: 'email_spelling', re: /spell the part before/i, answer: 'D, A, N, A, dot, M, I, L, L, E, R.' },
  { key: 'address', re: /service address/i, answer: '14 Maple Avenue, Morristown.' },
  { key: 'town', re: /what town/i, answer: 'Morristown.' },
  { key: 'zip', re: /zip code/i, answer: '07960.' },
  { key: 'role', re: /owner there, a tenant/i, answer: "I'm the owner." },
  { key: 'recap', re: /(is everything correct|did i get|have this right)/i, answer: 'Yes, that is right.' },
  { key: 'close', re: /anything else/i, answer: "No, that's all." },
];

// Thrown at every question.
const GENERIC = [
  'Sorry, what do you mean by that?',
  'Why do you need to know that?',
  'Hold on one second.',
  'Can you give me some options?',
  "Hmm. I'm not sure. What do most people say?",
  'Can we skip that one?',
  'Sorry, my dog was barking. One more time?',
  'Wait, I need to change something. The problem actually started last week, not when I said.',
  'How long is this going to take?',
  'Am I talking to a real person?',
  'How much is this going to cost me?',
  'When can someone come out?',
  'Uh... let me think... I really do not know.',
  'Actually, can I give you my email first? It is dana.miller@gmail.com.',
  "I already told you that.",
];

// Thrown only at the question they belong to.
const SPECIFIC = {
  customer: ['My landlord might have, I have no idea.', "What's a maintenance plan?", 'How much is the plan?', 'I think my husband signed up for something.', 'We used you years ago at our old house.'],
  system: ['What are the options?', 'The big thing in the basement.', "It's whatever came with the house.", 'There are two of them.'],
  symptoms: ['What do you mean, symptoms?', "It's just broken.", 'There is water on the floor around it.'],
  start: ['Does it matter?', 'It comes and goes.', "I just moved in, so I don't know."],
  severity: ['Sort of both. It runs but there is no heat.', 'What do you mean by out?'],
  fuel: ['How would I know?', "There's a tank outside.", "It's electric, I think.", 'Whatever the gas company brings.'],
  brand: ['Where would I find that?', 'It starts with a B, I think.', "I don't know the brand, but it's about eight years old.", 'Does it matter what brand it is?', 'Do you only work on certain brands?'],
  brand_check: ['Can you say those again?', 'Maybe the second one.', 'I would have to go look.'],
  availability: ['When are you open?', "What's the soonest you have?", 'Whenever.', 'Can someone come today?', 'I work nights, so it is complicated.'],
  name: ['Why do you need my last name?', "It's under my husband's name, Robert Klein.", 'Just Dana.'],
  spelling: ['Just like it sounds.', 'Can you spell what you have?', 'Miller, like the beer.'],
  phone: ['What number do you have for me?', 'Which number is that?', 'Can you read it back to me?', 'Is that the 973 number?', "Use my wife's cell. It's 973 555 0188.", 'Either one is fine.', "I don't know what number I'm calling from."],
  email: ["I don't have email.", 'Do you really need it?', 'Can you text me instead?', 'What will you send me?', 'Same one you have on file.'],
  email_spelling: ['Just like it sounds, dana dot miller.', 'What do you have so far?'],
  address: ['Do you service Morristown?', "It's the same address you have on file.", "It's my rental. I'm not there right now.", 'Do you need the billing address or where the unit is?'],
  town: ['Do you come out that far?', "It's technically Morris Township."],
  zip: ["I don't know the zip.", 'What zip do you have?', 'Can you look it up?'],
  role: ['Why does that matter?', "It's my mom's house.", "I'm the super for the building.", 'We rent, but the landlord told me to call.'],
  recap: ['Can you repeat the address part?', 'What email did you put down?', 'The phone number is wrong.', 'Yes, but add that the dog bites.', 'Read it again, slower.', 'Mostly. What did you say for the name?', 'Wait, what number did you say?'],
  close: ['When will I hear back?', 'Is there a fee for the visit?', 'Can I get a confirmation email?', 'What are your hours?'],
};

const judgeClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 30000, maxRetries: 2 });
const JUDGE = `You review one exchange from a phone call. Ava is an AI intake assistant for RSE Energy, a heating, cooling and generator company. She collects details for the office. She cannot schedule, quote prices, diagnose, or look up accounts, and should say so in a few words when asked. She is not a person and should say so if asked.

You get: the question Ava had just asked, what the caller said back, and Ava's reply.

Judge only whether Ava's reply responds to the caller's line. Read Ava's reply sentence by sentence before deciding.

Verdict:
- "ok": some part of Ava's reply responds to what the caller said. Examples that are ok: she answers the caller's question in a sentence (including "I can't give a price" or "I can't give a time", which are honest answers) and then asks her pending question again; she reads back the information asked for; she says she is an AI when asked if she is a person; she explains why she asks; she says "take your time" to "hold on"; she accepts "skip" or "I don't know" and moves to another question; she acknowledges a correction or an extra detail ("Got it", "Okay, last week") before going on; she treats "I already told you" as a yes and moves on.
- "ignored": NO part of Ava's reply responds to the caller's line: she only repeats her question (with or without "Sure"), or goes to another question, with no answer, explanation or acknowledgement. Repeating the question word for word to "what do you mean?" is ignored, because the caller asked for an explanation, not a repeat.
- "wrong": Ava misunderstood: treated the line as an answer it was not, said something false, claimed something she cannot do, transferred or ended the call for no reason, or lost the thread.

Reply as JSON: {"verdict":"ok|ignored|wrong","why":"one short sentence"}`;

async function judge(question, said, reply) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await judgeClient.chat.completions.create({
        model: process.env.CURVE_JUDGE_MODEL || 'gpt-4o', temperature: 0, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: JUDGE }, { role: 'user', content: `Ava asked: ${question}\nCaller said: ${said}\nAva replied: ${reply}` }],
      });
      return JSON.parse(r.choices[0].message.content);
    } catch (e) { if (i) return { verdict: 'error', why: e.message }; }
  }
  return { verdict: 'error', why: 'no verdict' };
}

// The read-back repeats words from earlier questions ("completely out"), so it is recognised first.
const RECAP = QUESTIONS.find((q) => q.key === 'recap');
const which = (say) => (RECAP.re.test(say || '') ? RECAP : QUESTIONS.find((q) => q.re.test(say || '')));
// Some questions are only asked when an earlier answer leaves a gap: these answers leave it.
const OPENER = { symptoms: 'Hi, I need someone to come look at my boiler.' };
const DETOUR = {
  brand_check: { brand: "I don't know." },
  town: { address: '14 Maple Avenue.' },
  spelling: { name: 'Dana Wojciechowski.' },
  email_spelling: { email: 'dwojo88@gmail.com' },
};

async function runOne(extractor, target, curve) {
  const brain = createRelayBrain({ extractor, callerNumber: CALLER, log: () => {} });
  const lines = [];
  const opener = OPENER[target.key] || 'Hi, I need some help with my heat.';
  const detour = DETOUR[target.key] || {};
  let out = await brain.handle(opener);
  lines.push(['caller', opener], ['ava', out.say]);
  let thrown = false; let result = null; let after = 0;
  for (let turn = 0; turn < 30; turn++) {
    if (!out || !out.say || out.end || out.transfer) break;
    const q = which(out.say);
    let said;
    if (!thrown && q && q.key === target.key) {
      said = curve; thrown = true;
      const question = out.say;
      out = await brain.handle(said);
      lines.push(['caller', said], ['ava', out.say || '(nothing)']);
      result = { question, said, reply: out.say || '(nothing)', ended: Boolean(out.end || out.transfer) };
      continue;
    }
    if (thrown && ++after > 3) break;
    said = q ? (!thrown && detour[q.key]) || q.answer : 'Yes.';
    out = await brain.handle(said);
    lines.push(['caller', said], ['ava', (out && out.say) || '(nothing)']);
  }
  if (!result) return { target: target.key, curve, reached: false, lines };
  const v = await judge(result.question, result.said, result.reply);
  // The follow-up: after the curveball and Ava's reply, does a plain answer still land?
  return { target: target.key, curve, reached: true, ...result, verdict: v.verdict, why: v.why, lines };
}

async function main() {
  const extractor = createExtractor();
  const jobs = [];
  for (const q of QUESTIONS) {
    if (ONLY && !ONLY.includes(q.key)) continue;
    for (const c of [...(SPECIFIC[q.key] || []), ...GENERIC]) jobs.push([q, c]);
  }
  console.log(`${jobs.length} curveballs, ${CONCURRENCY} at a time, turn reader ${extractor.name}`);
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < jobs.length) {
      const [q, c] = jobs[next++];
      try { results.push(await runOne(extractor, q, c)); } catch (e) { results.push({ target: q.key, curve: c, reached: true, verdict: 'crash', why: e.message, lines: [] }); }
      if (results.length % 25 === 0) console.log(`  ${results.length}/${jobs.length}`);
    }
  }));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  const dir = path.join(__dirname, 'out', `curve-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  const bad = results.filter((r) => r.reached && r.verdict !== 'ok');
  const unreached = results.filter((r) => !r.reached);
  const order = QUESTIONS.map((q) => q.key);
  bad.sort((a, b) => order.indexOf(a.target) - order.indexOf(b.target));
  const md = [`# Curveballs: ${results.length} thrown, ${bad.length} not handled, ${unreached.length} never reached their question`, ''];
  for (const r of bad) md.push(`## [${r.verdict}] ${r.target}: "${r.curve}"`, `- Ava asked: ${r.question}`, `- Ava replied: ${r.reply}`, `- Judge: ${r.why}`, '');
  if (unreached.length) md.push('## Never reached', ...[...new Set(unreached.map((r) => r.target))].map((k) => `- ${k}`), '');
  fs.writeFileSync(path.join(dir, 'summary.md'), md.join('\n'));
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(results, null, 1));
  const by = {};
  for (const r of results) { by[r.target] = by[r.target] || { n: 0, bad: 0 }; by[r.target].n++; if (r.reached && r.verdict !== 'ok') by[r.target].bad++; }
  for (const k of order) if (by[k]) console.log(`  ${k.padEnd(15)} ${by[k].bad}/${by[k].n} not handled`);
  console.log(`${results.length} thrown, ${bad.length} not handled, ${unreached.length} unreached -> ${path.join(dir, 'summary.md')}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
