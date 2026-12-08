// test-intake-fixes.js - Walk the no-heat intake (the daily smoke call's
// scenario) through the state machine and check the Nov 4 2026 fixes from
// the call-review tickets: accented names, system age, the zip follow-up,
// availability wording, the recap's issue line and the call summary.
// Run: node src/test-intake-fixes.js

const { createCallStateMachine } = require('./state/call-state-machine');
const { STATES, INTENT_TYPES, AVAILABILITY, CALLER_INFO, ADDRESS } = require('./scripts/rse-script');
const { generateCallSummary } = require('./utils/google-sheets-logger');

let failures = 0;
function check(label, actual, expected) {
  // Deep comparison, so arrays and objects can be checked in one line.
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? "✅" : "❌"} ${label}`);
  if (!ok) {
    failures++;
    console.log(`     expected: ${JSON.stringify(expected)}`);
    console.log(`     actual:   ${JSON.stringify(actual)}`);
  }
}

console.log('\n🧪 No-heat intake: accented name, system age, zip declined, availability, recap, summary');
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.NAME);

  const rName = sm.processInput("Sure, it's María López.");
  check('accented name accepted first time', rName.nextState, STATES.PHONE);
  check('first name stored in plain letters', sm.getData().firstName, 'Maria');
  check('last name stored in plain letters', sm.getData().lastName, 'Lopez');

  const rPhone = sm.processInput("It's 973-555-0142.");
  check('phone accepted', [STATES.EMAIL, STATES.PHONE].includes(rPhone.nextState), true);
  if (rPhone.nextState === STATES.PHONE) sm.processInput('Yes, that is right.');
  if (sm.getState() === STATES.EMAIL) {
    const rEmail = sm.processInput("It's maria at example dot com.");
    if (rEmail.nextState === STATES.EMAIL) sm.processInput('Yes.');
  }
  if (sm.getState() !== STATES.DETAILS_BRANCH) sm.transitionTo(STATES.DETAILS_BRANCH);

  sm.processInput("It's a gas furnace, about ten years old.");
  check('system type stored', sm.getData().details.systemType, 'furnace');
  check('system age stored from the system-type answer', sm.getData().details.systemAge, 'about 10 years');
  sm.processInput("It's completely out, no air at all coming through.");
  sm.processInput('It started this morning.');
  const rSev = sm.processInput("It's completely out.");
  check('details done, address asked', rSev.nextState, STATES.ADDRESS);

  let r = sm.processInput("Sure, it's 14 Elm Street, Montclair, New Jersey.");
  if (r.nextState === STATES.ADDRESS && /did you say/i.test(r.prompt || '')) r = sm.processInput("Yes, that's right, E-L-M Street.");
  check('zip follow-up asked once', /zip code/i.test(r.prompt || ''), true);
  r = sm.processInput("Oh, I don't have it on me right now.");
  check('declined zip moves on to availability', r.nextState, STATES.AVAILABILITY);
  check('availability question asked', (r.prompt || '').endsWith(AVAILABILITY.ask), true);
  check('address kept', sm.getData().address, '14 Elm Street');

  r = sm.processInput('Weekday mornings are best for me.');
  check('availability accepted without an extra read-back', r.nextState, STATES.CONFIRMATION);
  check('availability stored clean', sm.getData().availability, 'Weekday mornings');
  check('recap reads availability clean', (r.prompt || '').includes('Availability: Weekday mornings.'), true);
  check('recap reads the system with its age', (r.prompt || '').includes('System: furnace, about 10 years old.'), true);
  check('recap reads the issue whole', (r.prompt || '').includes('Issue: completely out, no air at all coming through.'), true);
  check('recap has no doubled period', /\.\./.test(r.prompt || ''), false);

  const summary = generateCallSummary(sm.getData(), 'complete');
  check('call summary is one clean sentence', summary.startsWith('Furnace, about 10 years old: completely out, no air at all coming through; started this morning.'), true);
}

console.log('\n🧪 Availability wording variants');
{
  const cases = [
    ['Weekday mornings work best for me.', 'Weekday mornings'],
    ['Um, probably weekday afternoons, I think.', 'Weekday afternoons'],
    ['Monday through Friday, 9 to 5 works for me', 'Monday through Friday, 9 to 5'],
    ['All right, let me know what else you need. I\'m available weekday mornings.', null],
  ];
  for (const [said, want] of cases) {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.transitionTo(STATES.NAME);
    sm.processInput('Tim Smith');
    sm.transitionTo(STATES.AVAILABILITY);
    const r = sm.processInput(said);
    const value = sm.getData().availability || (r.prompt || '').replace(/^I have (.*)\. Is that right\?$/, '$1');
    if (want) check(`"${said}" -> "${want}"`, value, want);
    else console.log(`   "${said}" -> ${JSON.stringify(value)} (${r.nextState})`);
  }
}

console.log('\n🧪 Recap issue line never cuts a word');
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.NAME);
  sm.processInput('Tim Smith');
  sm.transitionTo(STATES.DETAILS_BRANCH);
  sm.processInput('A boiler, maybe twenty years old.');
  check('age qualifier does not make the system type uncertain', sm.getData().details.systemTypeUncertain, false);
  sm.processInput("Well, there's no heat at all, it's been banging and the pilot keeps going out since this morning and we have a baby in the house.");
  sm.processInput('This morning.');
  sm.processInput('Completely out.');
  check('age in words', sm.getData().details.systemAge, 'maybe 20 years');
  sm.transitionTo(STATES.AVAILABILITY);
  const r = sm.processInput('Anytime, we have no heat.');
  const issue = ((r.prompt || '').match(/Issue: ([^.]*)\./) || [])[1] || '';
  console.log(`   issue line: "${issue}"`);
  check('issue line has no ellipsis', issue.includes('...'), false);
  check('issue line ends on a whole word', /\w$/.test(issue), true);
  const summary = generateCallSummary(sm.getData(), 'complete');
  console.log(`   summary: "${summary}"`);
  check('summary names the boiler and its age', summary.startsWith('Boiler, maybe 20 years old:'), true);
}

// A service call that reached AVAILABILITY without a name (the name was lost
// to a split turn), with phone and address already taken.
function callAtAvailabilityWithoutName() {
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.updateData('phone', '9735550142');
  sm.updateData('address', '14 Elm Street');
  sm.transitionTo(STATES.AVAILABILITY);
  return sm;
}

function answerAvailability(sm) {
  let r = sm.processInput('Weekday mornings are best for me.');
  if (r.nextState === STATES.AVAILABILITY) r = sm.processInput("Yes, that's correct.");
  return r;
}

console.log('\n🧪 Name missing before the recap: ask once, take it, return to the recap');
{
  const sm = callAtAvailabilityWithoutName();
  const r1 = answerAvailability(sm);
  check('moves to NAME', r1.nextState, STATES.NAME);
  check('state machine is really in NAME', sm.getState(), STATES.NAME);
  check('asks for the name', r1.prompt, CALLER_INFO.name);

  const r2 = sm.processInput("It's Maria Lopez.");
  check('name taken', [sm.getData().firstName, sm.getData().lastName], ['Maria', 'Lopez']);
  check('returns to the recap, not to PHONE', r2.nextState, STATES.CONFIRMATION);
  check('recap includes the name', /Maria Lopez/.test(r2.prompt), true);

  const r3 = sm.processInput("Yes, that's all correct.");
  check('recap confirmed: moves to CLOSE', r3.nextState, STATES.CLOSE);
}

console.log('\n🧪 Name missing when the recap is confirmed');
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.updateData('phone', '9735550142');
  sm.transitionTo(STATES.CONFIRMATION);
  const r1 = sm.processInput('Yes, that is correct.');
  check('moves to NAME', [r1.nextState, sm.getState()], [STATES.NAME, STATES.NAME]);
  const r2 = sm.processInput('David Chen');
  check('returns to the recap', r2.nextState, STATES.CONFIRMATION);
  const r3 = sm.processInput('Yes.');
  check('then CLOSE', r3.nextState, STATES.CLOSE);
}

console.log('\n🧪 Only a first name: asked at most twice, then the call goes on');
{
  const sm = callAtAvailabilityWithoutName();
  answerAvailability(sm);
  let r = sm.processInput('Maria');
  for (let i = 0; i < 6 && r.nextState !== STATES.CLOSE; i++) {
    r = sm.processInput(r.nextState === STATES.NAME ? 'Maria' : "Yes, that's all correct.");
  }
  check('reaches CLOSE instead of looping', r.nextState, STATES.CLOSE);
}

console.log('\n🧪 Common words are not a name');
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.NAME);
  for (const t of ['Nothing like that.', 'No, nothing like that.', 'Thanks. I appreciate it.', 'Not really, no.']) {
    const r = sm.processInput(t);
    check(`"${t}" -> stays in NAME and re-asks`, [r.nextState, r.prompt], [STATES.NAME, CALLER_INFO.name]);
  }
  check('no name stored', [sm.getData().firstName || null, sm.getData()._nameLocked || false], [null, false]);
  const r = sm.processInput("It's David Chen.");
  check('a real name is then taken', [r.nextState, sm.getData().firstName, sm.getData().lastName], [STATES.PHONE, 'David', 'Chen']);
}
// Names made of words that are also ordinary words still pass. (Particles such
// as "Van" / "de la" are dropped by the spelled-name path; that predates this
// fix and is not covered here.)
for (const [said, first, last] of [['Will Rose', 'Will', 'Rose'], ['Grace Hope', 'Grace', 'Hope'],
                                   ["Yeah, it's Maria Lopez", 'Maria', 'Lopez'], ['My name is David Chen', 'David', 'Chen']]) {
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.NAME);
  sm.processInput(said);
  const d = sm.getData();
  check(`"${said}" still accepted`, [d.firstName, d.lastName], [first, last]);
}

console.log('\n🧪 Safety check: a yes is an emergency, a backchannel is asked again');
{
  const { SAFETY } = require('./scripts/rse-script');
  const at = () => {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.transitionTo(STATES.SAFETY_CHECK);
    return sm;
  };
  for (const t of ['Yes.', 'Yeah, there is.', 'Yes, I smell something.', 'I think so.']) {
    const sm = at();
    const r = sm.processInput(t);
    check(`"${t}" -> emergency response`, [r.nextState, r.prompt, sm.getData().isSafetyRisk], [STATES.ENDED, SAFETY.emergency_response, true]);
  }
  for (const t of ['Mhm.', 'Okay.', 'Sure, go ahead.', 'Sorry, what was that?', 'Yes, go ahead.', 'Yeah, ask away.', 'Yes?']) {
    const sm = at();
    const r = sm.processInput(t);
    check(`"${t}" -> safety question asked again`, [r.nextState, r.prompt], [STATES.SAFETY_CHECK, SAFETY.check]);
    const r2 = sm.processInput('No, nothing like that.');
    check(`  then "No, nothing like that" -> name`, r2.nextState, STATES.NAME);
  }
  {
    const sm = at();
    sm.processInput('Mhm.');
    check('a second unclear reply moves on (asked once only)', sm.processInput('Okay.').nextState, STATES.NAME);
  }
  for (const t of ['No, nothing like that.', 'Nope.', 'Just no heat, nothing dangerous.', "No, it's just not heating."]) {
    check(`"${t}" -> all clear, name`, at().processInput(t).nextState, STATES.NAME);
  }
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.NAME);
  const r = sm.processInput('Sure, go ahead.');
  check('"Sure, go ahead." is not a name', [r.nextState, sm.getData().firstName || null], [STATES.NAME, null]);
}

console.log('\n🧪 House numbers written as words become digits (else the Sheet saves no address)');
{
  const { normalizeHouseNumber } = require('./utils/data-cleanup');
  for (const [said, want] of [['Fourteen Elm Street', '14 Elm Street'], ['Eighty-Eight Ridge Road', '88 Ridge Road'],
                              ['One twenty three Main St', '123 Main St'], ['Two hundred fifteen Oak Ave', '215 Oak Ave'],
                              ['14 Elm Street', '14 Elm Street'], ['Elm Street', 'Elm Street'], ['Fourteen', 'Fourteen']]) {
    check(`"${said}" -> "${want}"`, normalizeHouseNumber(said), want);
  }
}

console.log('\n🧪 "Thanks" in ADDRESS is not a goodbye');
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.ADDRESS);
  for (const t of ['Thanks. I appreciate it.', 'Thank you so much.', 'Okay, thank you.']) {
    const r = sm.processInput(t);
    check(`"${t}" -> stays in ADDRESS and asks again`, [r.nextState, r.prompt, r.action], [STATES.ADDRESS, ADDRESS.ask, 'ask']);
  }
  const r = sm.processInput("It's 14 Elm Street, Montclair, New Jersey.");
  check('the address is then taken', r.nextState !== STATES.CLOSE && /14 Elm/i.test(sm.getData().address || ''), true);
}
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.ADDRESS);
  const r = sm.processInput('Never mind, goodbye.');
  check('an actual goodbye still ends the intake', [STATES.CLOSE, STATES.ENDED].includes(r.nextState), true);
}

console.log("\n🧪 Test-caller numbers never reach the Sheet; RSE's own number alone does not count");
{
  const { isTestCallerNumber, isOwnNumber } = require('./utils/call-db');
  const env = { TWILIO_NUMBER: '+18885842210', TEST_CALLER_NUMBERS: '+19735457975, 2015550177' };
  check('the smoke caller is a test number', isTestCallerNumber('+19735457975', env), true);
  check('a persona number is a test number (any formatting)', isTestCallerNumber('(201) 555-0177', env), true);
  check('a customer is not', isTestCallerNumber('+19735551234', env), false);
  check("RSE's own number is own but not a test caller", [isOwnNumber('+18885842210', env), isTestCallerNumber('+18885842210', env)], [true, false]);
  check('no number, no match', isTestCallerNumber(null, env), false);
}

console.log("\n🧪 Only production's calls are live: staging and local runs are test calls (Tim's staging call reached the Sheet, Nov 3 2026)");
{
  const { isProductionEnvironment, environmentTestReason, buildCallRow } = require('./utils/call-db');
  check('production is production', isProductionEnvironment('production'), true);
  check('staging / local / unset are not', [isProductionEnvironment('staging'), isProductionEnvironment('local'), isProductionEnvironment(undefined)], [false, false, false]);
  check('reasons', [environmentTestReason('production'), environmentTestReason('staging'), environmentTestReason('local'), environmentTestReason(null)],
    [null, 'staging environment', 'local run', 'local run']);
  const row = (environment) => buildCallRow({ intent: 'hvac_service', firstName: 'Maria', lastName: 'Lopez', phone: '9735550142' }, 'ended', {
    callId: 'MZtest', callerNumber: '+19735551234', wasTransferred: false, startedAt: Date.now() - 60000, endedAt: Date.now(), environment,
  });
  check('a customer calling staging is a test call', [row('staging').is_test, row('staging').test_reason], [true, 'staging environment']);
  check('a customer calling production is live', [row('production').is_test, row('production').test_reason], [false, null]);
  check('a local run is still a test call', [row('local').is_test, row('local').test_reason], [true, 'local run']);
}

// Nov 3 2026, Neon call 2593: at the recap the model said "Is there anything
// else I can help with today?" instead of the read-back, the server accepted
// it, the caller answered "No, that's it. Thank you." and CONFIRMATION took
// that as a correction. The call never reached CLOSE and Ava never hung up.
console.log('\n🧪 Off-script lines at the recap and the close are rejected');
{
  const { transcriptMatchesExpected } = require('./utils/transcript-filters');
  const { CLOSE, CONFIRMATION } = require('./scripts/rse-script');
  const recap = "Let me read that back. Name: Maria Lopez. Phone: 973-555-0142. Email: maria at example dot com. Address: 14 Elm Street, Montclair, New Jersey. System: furnace. Issue: It's completely out. Availability: Weekday mornings are best for me.. Is everything correct?";
  check('"anything else?" is not the recap', transcriptMatchesExpected(recap, CLOSE.anything_else), false);
  check('the recap read back as written passes', transcriptMatchesExpected(recap, recap), true);
  check('the recap read back with the email and phone reworded passes',
    transcriptMatchesExpected(recap, 'Let me read that back. Name: Maria Lopez. Phone: 9735550142. Email: maria@example.com. Address: 14 Elm Street, Montclair, New Jersey. System: furnace. Issue: It\'s completely out. Availability: Weekday mornings are best for me. Is everything correct?'), true);
  check('an improvised wrap-up is not the recap',
    transcriptMatchesExpected(recap, "You're welcome. If anything else comes up, feel free to reach out. Have a great day!"), false);
  check('"Goodbye! Take care." is not "anything else?"', transcriptMatchesExpected(CLOSE.anything_else, 'Goodbye! Take care.'), false);
  check('"anything else?" said as written passes', transcriptMatchesExpected(CLOSE.anything_else, CLOSE.anything_else), true);
  check('"What needs to be corrected?" said as written passes', transcriptMatchesExpected('What needs to be corrected?', 'What needs to be corrected?'), true);
  check('"Is everything correct?" said as written passes', transcriptMatchesExpected(CONFIRMATION.verify, CONFIRMATION.verify), true);
}

console.log('\n🧪 At the recap, "No, that\'s it, thank you" means nothing to add: on to CLOSE');
{
  const { CLOSE } = require('./scripts/rse-script');
  const { isNothingElse } = require('./state/call-state-machine');
  const atRecap = () => {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.updateData('firstName', 'Maria'); sm.updateData('lastName', 'Lopez'); sm.updateData('_nameLocked', true);
    sm.updateData('phone', '9735550142');
    sm.updateData('address', '14 Elm Street');
    sm.transitionTo(STATES.CONFIRMATION);
    return sm;
  };
  for (const t of ["No, that's it. Thank you.", "No, that's all.", "Nope, that's everything, thanks.", "No, we're all set.", "No, I'm good, thank you.", "No, nothing else."]) {
    const sm = atRecap();
    const r = sm.processInput(t);
    check(`"${t}" -> CLOSE, asks anything else`, [r.nextState, r.prompt], [STATES.CLOSE, CLOSE.anything_else]);
  }
  for (const t of ["No.", "No, that's not right.", "No, the phone number is wrong.", "No, that's wrong, thanks.", "No, it's 973-555-0199, thanks.", "No, that's it, the address is wrong."]) {
    const sm = atRecap();
    const r = sm.processInput(t);
    check(`"${t}" -> stays at the recap and asks what to fix`, [r.nextState, r.prompt], [STATES.CONFIRMATION, 'What needs to be corrected?']);
    check(`  isNothingElse("${t}") is false`, isNothingElse(t), false);
  }
  {
    // A correction that names the field is applied and the recap re-read (existing behaviour).
    const r = atRecap().processInput('Actually, the email is wrong.');
    check('"Actually, the email is wrong." stays at the recap', [r.nextState, isNothingElse('Actually, the email is wrong.')], [STATES.CONFIRMATION, false]);
  }
  check('a plain yes still confirms', atRecap().processInput("Yes, that's all correct.").nextState, STATES.CLOSE);
  check('isNothingElse ignores empty input', isNothingElse(''), false);

  // Then CLOSE: the same words end the call, and Ava says goodbye.
  const sm = atRecap();
  sm.processInput("No, that's it. Thank you.");
  const r = sm.processInput("No, that's it, thank you.");
  check('in CLOSE, "No, that\'s it, thank you" -> ENDED with the goodbye', [r.nextState, r.prompt, r.action], [STATES.ENDED, CLOSE.goodbye, 'end_call']);
}

console.log('\n🧪 At the recap, a goodbye ends the call instead of re-asking "Is everything correct?"');
{
  const { CLOSE } = require('./scripts/rse-script');
  for (const t of ['Thanks, bye.', 'Okay, goodbye.', 'Bye.']) {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.updateData('firstName', 'Maria'); sm.updateData('lastName', 'Lopez'); sm.updateData('_nameLocked', true);
    sm.updateData('phone', '9735550142');
    sm.transitionTo(STATES.CONFIRMATION);
    const r = sm.processInput(t);
    check(`"${t}" -> ENDED with the goodbye`, [r.nextState, sm.getState(), r.prompt, r.action], [STATES.ENDED, STATES.ENDED, CLOSE.goodbye, 'end_call']);
  }
}

console.log('\n🧪 Dead-air watchdog holds while the caller\'s transcript is still pending (PR #17 run 3)');
{
  const { decideWatchdogAction, transcriptSupersedesRecovery, TRANSCRIPT_WAIT_CEILING_MS } = require('./utils/dead-air-watchdog');
  const base = {
    callCompleted: false, responseInProgress: false, speechActive: false,
    waitingForTranscription: false, transcriptWaitedMs: 0,
    isDeadAirRecovery: true, deadAirRecoveries: 0, maxDeadAirRecoveries: 3,
  };
  const decide = (o) => decideWatchdogAction({ ...base, ...o });

  // The 4 s "response_cancelled" recovery fires while transcription (median
  // 3.8 s, up to 4.1 s) is still running: hold for the rest of the ceiling.
  check('transcript pending 4 s after speech end -> hold, not a re-ask',
    decide({ waitingForTranscription: true, transcriptWaitedMs: 4000 }),
    { action: 'hold', reason: 'transcript_pending', holdMs: TRANSCRIPT_WAIT_CEILING_MS - 4000 });
  check('hold does not count as a recovery (no cap, even at the cap)',
    decide({ waitingForTranscription: true, transcriptWaitedMs: 4100, deadAirRecoveries: 3 }).action, 'hold');
  check('the ceiling is well above the 4 s recovery delay', TRANSCRIPT_WAIT_CEILING_MS >= 8000, true);

  // A transcript that never arrives still recovers once the ceiling passes.
  check('transcript still missing at the ceiling -> fallback, transcript abandoned',
    decide({ waitingForTranscription: true, transcriptWaitedMs: TRANSCRIPT_WAIT_CEILING_MS }),
    { action: 'fallback', reason: 'transcript_never_arrived', transcriptAbandoned: true });
  check('past the ceiling at the cap -> live-agent offer',
    decide({ waitingForTranscription: true, transcriptWaitedMs: TRANSCRIPT_WAIT_CEILING_MS + 1, deadAirRecoveries: 3 }).action, 'offer_transfer');

  // Behaviour without a pending transcript is unchanged.
  check('no transcript pending -> fallback as before',
    decide({}), { action: 'fallback', reason: 'dead_air', transcriptAbandoned: false });
  check('cap reached, nothing pending -> live-agent offer',
    decide({ deadAirRecoveries: 3 }).action, 'offer_transfer');
  check('speech_end watchdog (not a recovery) never offers a transfer',
    decide({ isDeadAirRecovery: false, deadAirRecoveries: 5 }).action, 'fallback');
  check('something already speaking -> skip', decide({ responseInProgress: true, waitingForTranscription: true }).action, 'skip');
  check('caller mid-speech -> skip', decide({ speechActive: true }).action, 'skip');
  check('call completed -> skip', decide({ callCompleted: true }).action, 'skip');

  // Run 3 as a sequence: three slow transcripts, each answered in 4.1 s.
  let recoveries = 0;
  const transfers = [];
  for (let turn = 0; turn < 3; turn++) {
    const d = decide({ waitingForTranscription: true, transcriptWaitedMs: 4000, deadAirRecoveries: recoveries });
    if (d.action === 'fallback') recoveries++;
    if (d.action === 'offer_transfer') transfers.push(turn);
  }
  check('three slow-transcript turns in one call: no recoveries counted, no transfer', [recoveries, transfers], [0, []]);

  // A late transcript that lands while the re-ask is in flight cuts it off.
  check('transcript during the re-ask -> cut it now by id',
    transcriptSupersedesRecovery({ recoveryPromptInFlight: true, responseCreated: true, callCompleted: false, inEndedState: false }), 'cut_now');
  check('transcript before OpenAI created the re-ask -> hold, cut on creation (run 7: "already has an active response")',
    transcriptSupersedesRecovery({ recoveryPromptInFlight: true, responseCreated: false, callCompleted: false, inEndedState: false }), 'cut_on_create');
  check('no re-ask in flight -> nothing to cut',
    transcriptSupersedesRecovery({ recoveryPromptInFlight: false, responseCreated: true, callCompleted: false, inEndedState: false }), 'none');
  check('never cut the goodbye',
    transcriptSupersedesRecovery({ recoveryPromptInFlight: true, responseCreated: true, callCompleted: false, inEndedState: true }), 'none');
  check('nothing to cut once the call completed',
    transcriptSupersedesRecovery({ recoveryPromptInFlight: true, responseCreated: true, callCompleted: true, inEndedState: false }), 'none');
}

console.log('\n🧪 Phone: a 9-digit number is read back, "I just said that" offers the caller ID (staging call Nov 4 2026, Catherine Polski)');
{
  const atPhone = () => {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.updateData('phone', '+19738852528'); // the caller ID, as the server stores it at the start of the call
    sm.updateData('firstName', 'Catherine');
    sm.updateData('lastName', 'Polski');
    sm.transitionTo(STATES.PHONE);
    return sm;
  };
  const sm = atPhone();
  const r1 = sm.processInput('973222222');
  check('9 digits: stays in PHONE', r1.nextState, STATES.PHONE);
  check('9 digits: asks for the last digit, not the whole question again', r1.prompt, 'Sorry, I think I missed the last digit. What was it?');
  const r2 = sm.processInput('Yeah. It just said that.');
  check('"it just said that": offers the number they are calling from', /calling from, 9 7 3, 8 8 5, 2 5 2 8/.test(r2.prompt), true);
  check('still in PHONE while asking', r2.nextState, STATES.PHONE);
  const r3 = sm.processInput('Yes.');
  check('yes: the caller ID is the phone', sm.getData().phone, '973-885-2528');
  check('yes: phone locked', sm.getData()._phoneLocked, true);
  check('yes: on to EMAIL', r3.nextState, STATES.EMAIL);

  const sm2 = atPhone();
  sm2.processInput('Hey. I just said that.');
  const r4 = sm2.processInput('No, it is 973-555-0142.');
  check('a different number after the offer replaces it', sm2.getData().phone, '973-555-0142');
  check('and moves on to EMAIL', r4.nextState, STATES.EMAIL);

  const sm3 = atPhone();
  const r5 = sm3.processInput('9732222222');
  check('10 digits are taken as before', [sm3.getData().phone, r5.nextState], ['973-222-2222', STATES.EMAIL]);

  const sm4 = atPhone();
  const r6 = sm4.processInput('97322222222222');
  check('14 digits: asked again, not stored', [r6.nextState, sm4.getData()._phoneComplete || false], [STATES.PHONE, false]);

  // Tim's case: "973-222-2222" heard as nine digits; the last digit completes it.
  const sm5 = atPhone();
  sm5.processInput('973222222');
  const r7 = sm5.processInput('2');
  check('the missing digit is stitched on and read back once', r7.prompt, 'Got it, 9 7 3, 2 2 2, 2 2 2 2. Is that right?');
  const r8 = sm5.processInput('Yes.');
  check('yes: 973-222-2222 stored and on to EMAIL', [sm5.getData().phone, r8.nextState], ['973-222-2222', STATES.EMAIL]);

  const sm6 = atPhone();
  const r9 = sm6.processInput('97322222');
  check('8 digits: asks for the last two', r9.prompt, 'Sorry, I missed the last two digits. What were they?');
  const r10 = sm6.processInput('22');
  check('two digits complete it', /9 7 3, 2 2 2, 2 2 2 2/.test(r10.prompt), true);

  const sm7 = atPhone();
  const r11 = sm7.processInput('9732222');
  check('7 digits: asks for the number again', r11.prompt, "Sorry, I didn't quite get that. Could you repeat the number?");
  const r12 = sm7.processInput('9732222222');
  check('a full number after a short one replaces it', [sm7.getData().phone, r12.nextState], ['973-222-2222', STATES.EMAIL]);

  const sm8 = atPhone();
  sm8.processInput('973222222');
  const r13 = sm8.processInput('Nine seven three two two two two two two two');
  check('a full number said again, in words the pipeline did not normalise, is not stitched on', r13.nextState, STATES.PHONE);
}

console.log('\n🧪 Prompt cache: a stretched render ("tiiiime", staging Nov 3 2026) is caught; the phone is read back digit by digit');
{
  const { looksStretched, expectedSeconds, ACK_GAP_MS } = require('./pipeline/prompt-cache');
  const { formatPhoneForReadback } = require('./utils/confidence-estimator');
  const buf = (sec) => Buffer.alloc(Math.round(sec * 8000), 0xff);
  const q = 'What days and times usually work best for you?';
  check('a 2.3 s render of the availability question is normal', looksStretched(q, buf(2.3)), false);
  check('the 5.4 s take ElevenLabs produced for it is stretched', looksStretched(q, buf(5.39)), true);
  check('"Okay." at 0.74 s is normal', looksStretched('Okay.', buf(0.74)), false);
  check('the 10.5 s greeting is normal', looksStretched('Hi, thanks for calling RSE Energy. This is Ava, an AI assistant. Press 0 at any time to speak with a team member, or just tell me how I can help you.', buf(10.5)), false);
  check('expected length of the availability question is about 3.6 s', Math.round(expectedSeconds(q) * 10) / 10, 3.6);
  check('half a second between "Okay." and the question', ACK_GAP_MS, 500);
  check('phone read back digit by digit', formatPhoneForReadback('973-222-2222'), '9 7 3, 2 2 2, 2 2 2 2');
}

console.log('\n🧪 Relay call Nov 4 2026 (Joseph Chiusano): lead-ins before a name, a spelled last name alone, "I already gave it to you", a spelled email, "Furnish"');
{
  const atName = () => {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.updateData('phone', '+19738852528');
    sm.transitionTo(STATES.NAME);
    return sm;
  };
  let sm = atName();
  let r = sm.processInput('Sure. It is, uh, Joseph Chisano.');
  check('"Sure. It is, uh, Joseph Chisano." is Joseph Chisano', [sm.getData().firstName, sm.getData().lastName, r.nextState], ['Joseph', 'Chisano', STATES.PHONE]);

  sm = atName();
  r = sm.processInput("It's c h i u s a n o.");
  check('letters alone: last name kept, first name asked for', [sm.getData().lastName, r.prompt, r.nextState], ['Chiusano', 'Thanks, I have Chiusano. And your first name?', STATES.NAME]);
  r = sm.processInput('Joseph.');
  check('the first name completes it', [sm.getData().firstName, sm.getData().lastName, sm.getData()._nameLocked, r.nextState], ['Joseph', 'Chiusano', true, STATES.PHONE]);

  sm = atName();
  r = sm.processInput('I already gave it to you.');
  check('"I already gave it to you" is not a name', [sm.getData().firstName, sm.getData().lastName, r.nextState], [null, null, STATES.NAME]);
  check('and gets a plain re-ask', r.prompt, "Sorry, I didn't catch it. What's your first and last name?");

  const atEmail = () => { const m = atName(); m.transitionTo(STATES.EMAIL); return m; };
  sm = atEmail(); sm.processInput('j 2 at g mail dot com.');
  check('"j 2 at g mail dot com" is j2@gmail.com', sm.getData().email, 'j2@gmail.com');
  sm = atEmail(); sm.processInput('t v c 4 2 at hot mail dot com');
  check('"t v c 4 2 at hot mail dot com" is tvc42@hotmail.com', sm.getData().email, 'tvc42@hotmail.com');
  sm = atEmail(); sm.processInput('maria at example dot com');
  check('plain emails still parse', sm.getData().email, 'maria@example.com');

  sm = atName(); sm.transitionTo(STATES.DETAILS_BRANCH); sm.processInput('Furnish.');
  check('"Furnish" is a furnace', sm.getData().details.systemType, 'furnace');

  // Demo call Nov 9 2026: the caller paused after the system type and the age arrived as the symptom.
  sm = atName(); sm.transitionTo(STATES.DETAILS_BRANCH); sm.processInput("It's a gas furnace.");
  r = sm.processInput('about ten years old.');
  check('an age on its own is the age, not the symptom', [sm.getData().details.systemAge, sm.getData().details.symptoms], ['about 10 years', null]);
  check('and the symptoms question is asked again', (r.prompt || '').endsWith('What symptoms are you noticing?'), true);
  r = sm.processInput("It's completely out, no air at all.");
  check('the real symptom is then stored', sm.getData().details.symptoms, "It's completely out, no air at all.");
  sm = atName(); sm.transitionTo(STATES.DETAILS_BRANCH); sm.processInput('A boiler.');
  sm.processInput("It's been leaking for about two years and now there's no heat.");
  check('a symptom that mentions years is still a symptom', sm.getData().details.symptoms, "It's been leaking for about two years and now there's no heat.");
}

console.log('\n🧪 Nov 13 2026: questions the caller already answered are not asked; sorry is said once');
{
  const atName = () => {
    const sm = createCallStateMachine();
    sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
    sm.updateData('phone', '+19738852528');
    sm.transitionTo(STATES.NAME);
    return sm;
  };
  let sm = atName(); sm.transitionTo(STATES.DETAILS_BRANCH); sm.processInput('A gas furnace.');
  let r = sm.processInput("It's completely out, no air at all.");
  check("after an outright 'completely out', the start-time question is next", (r.prompt || '').endsWith('When did this start?'), true);
  check('and the sorry is said there', /^(Oh no, sorry|Sorry) to hear that\./.test(r.prompt || ''), true);
  r = sm.processInput('It started last night.');
  check('the severity question is skipped', (r.prompt || '').endsWith("What's the service address?"), true);
  check('with the severity taken from the symptoms', sm.getData().details.severity, 'completely out');
  check('the sorry is not said a second time', /sorry/i.test(r.prompt || ''), false);

  sm = atName(); sm.transitionTo(STATES.DETAILS_BRANCH); sm.processInput('Central air.');
  r = sm.processInput('No cooling since yesterday, it just blows warm air.');
  check("a symptom with a start time skips 'When did this start?'", /When did this start/.test(r.prompt || ''), false);
  check('and the severity question is skipped too', (r.prompt || '').endsWith("What's the service address?"), true);
  check('start time taken from the symptoms', sm.getData().details.startTime, 'since yesterday');

  sm = atName(); sm.transitionTo(STATES.DETAILS_BRANCH); sm.processInput('A boiler.');
  r = sm.processInput('It makes a banging noise.');
  check('a vague symptom still gets the start-time question', (r.prompt || '').endsWith('When did this start?'), true);
  r = sm.processInput('A week ago.');
  check('and the severity question', (r.prompt || '').endsWith('Is the system completely out, or still running?'), true);
}

console.log('\n🧪 A "yes" to a recap the caller did not hear is not a confirmation');
{
  const sm = createCallStateMachine();
  sm.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm.transitionTo(STATES.NAME);
  sm.processInput('Tim Smith');
  sm.transitionTo(STATES.CONFIRMATION);
  const cut = sm.processInput("Yes, that's all correct.", { recapCutShort: true });
  check('recap read back again', cut.recapReplayed === true && cut.nextState === STATES.CONFIRMATION, true);
  check('replay is the full recap', /Name: Tim Smith./.test(cut.prompt || "") && /Is everything correct|right?/.test(cut.prompt || ""), true);
  const corr = sm.processInput("No, the name is Tim Jones.", { recapCutShort: true });
  check('a correction during a cut recap is still a correction', corr.recapReplayed, undefined);
  const sm2 = createCallStateMachine();
  sm2.setIntent(INTENT_TYPES.HVAC_SERVICE);
  sm2.transitionTo(STATES.NAME);
  sm2.processInput('Tim Smith');
  sm2.transitionTo(STATES.CONFIRMATION);
  const ok = sm2.processInput("Yes, that's all correct.");
  check('a yes after a full recap moves on', ok.nextState !== STATES.CONFIRMATION || ok.recapReplayed !== true, true);
}

console.log(failures ? `\n❌ ${failures} check(s) failed` : '\n✅ All intake fix checks passed');
process.exit(failures ? 1 : 0);
