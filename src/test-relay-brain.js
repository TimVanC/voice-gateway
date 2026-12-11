/**
 * The relay brain (src/relay-brain.js) with a scripted turn reader in place of
 * the model, so every rule the brain enforces is checked the same way every
 * time: what gets stored, what is refused, when the call ends or transfers.
 *
 *   node src/test-relay-brain.js
 */
const { firstPerson, brandHelp, fuelHelp, createRelayBrain, systemFromDescription, grounding, titleName, spelledEmail, emailForSpeech, emailLetterDoubt, pickLetter } = require('./relay-brain');
const { shapeForSpeech: speech } = require('./pipeline/speech-shaping');
const { spelledEmailIn } = require('./unprompted-spelling');
const { SAFETY, CLOSE } = require('./scripts/rse-script');

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? '✅' : '❌'} ${label}${ok ? '' : `\n     got      ${JSON.stringify(actual)}\n     expected ${JSON.stringify(expected)}`}`);
}
const has = (text, part) => String(text || '').includes(part);

/** A brain whose model answers are scripted: reads[i] is returned for the i-th turn that reaches the model. */
// The checks below were written when Ava asked the safety question and took the contact details first.
// They test what is stored and refused, not the order, so they keep that order; the order callers get
// now (problem first, no safety question) is checked in its own blocks at the top.
function brainWith(reads, callerNumber = '+19735550100', opts = { safetyQuestion: true, contactFirst: true }) {
  let i = 0;
  const extractor = { name: 'scripted', extract: async () => { const r = reads[i++]; if (!r) throw new Error('no scripted read left'); if (r instanceof Error) throw r; return { fields: [], flags: [], reply: '', ...r }; } };
  // The good-to-know questions (fuel, brand, customer, owner) are off here unless a block asks for them:
  // the checks written before Dec 11 2026 script every model read in order.
  const brain = createRelayBrain({ extractor, callerNumber, log: () => {}, extras: false, ...opts });
  return { brain, used: () => i };
}
const liveBrain = (reads) => brainWith(reads, '+19735550100', { safetyQuestion: false, contactFirst: false });
const f = (k, v) => ({ k, v });

(async () => {
  console.log('🧪 The order callers get: the problem first, no safety question, contact details last');
  {
    const { brain } = liveBrain([
      { fields: [f('intent', 'hvac_service')] },
      { fields: [f('system_type', 'furnace')] },
      { fields: [f('symptoms', 'no heat')] },
      { fields: [f('start_time', 'this morning')] },
      { fields: [f('severity', 'completely out')] },
      { fields: [f('availability', 'weekday mornings')] },
      { fields: [f('email', 'maria@example.com')] },
      { fields: [f('street', '14 Elm Street'), f('city', 'Montclair'), f('state', 'NJ'), f('zip', '07042')] },
    ]);
    let o = await brain.handle("Hi, I'm having an HVAC issue.");
    check('no safety question: straight to the system', [has(o.say, 'smoke'), has(o.say, 'type of system')], [false, true]);
    o = await brain.handle("It's a furnace.");
    check('then the symptoms', has(o.say, 'symptoms'), true);
    o = await brain.handle("There's no heat.");
    o = await brain.handle('It started this morning.');
    o = await brain.handle("It's completely out.");
    check('then availability', has(o.say, 'days and times'), true);
    o = await brain.handle('Weekday mornings.');
    check('then the name', has(o.say, 'first and last name'), true);
    o = await brain.handle('Maria Lopez.');
    check('then the phone', has(o.say, 'phone number'), true);
    o = await brain.handle("It's 973-555-0100.");
    check('then the email', has(o.say, 'email'), true);
    o = await brain.handle('maria at example dot com');
    check('then the address', has(o.say, 'service address'), true);
    o = await brain.handle('14 Elm Street, Montclair, New Jersey 07042.');
    check('then the read-back', o.recap === true && has(o.say, 'Name: Maria Lopez.'), true);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')], flags: ['hazard_now'] }]);
    const o = await brain.handle("My furnace is out and I smell gas in the basement right now.");
    check('a gas smell the caller brings up still gets the 911 line', [o.say, o.end], [SAFETY.emergency_response, true]);
  }

  console.log('\n🧪 A caller who does not know the system is helped, not asked the same question again (call 2795)');
  {
    const { brain } = liveBrain([
      { fields: [f('intent', 'hvac_service')] },
      { flags: ['unclear'], reply: 'Common ones are a furnace, a boiler, central air, a heat pump, a mini split, or a thermostat.' },
      { fields: [f('system_type', 'unknown')], flags: ['unclear'] },
    ]);
    await brain.handle("I'm having an HVAC issue.");
    let o = await brain.handle("I'm not too sure. What are some examples of what it might be?");
    check('one helping question, not the same question', [has(o.say, 'vents'), has(o.say, 'What type of system')], [true, false]);
    o = await brain.handle("It's, like I said, I'm not too sure, but it looks like this large cylinder, it's gray, and has pipes coming out of it.");
    check('the description is answered', has(o.say, 'That sounds like a boiler or a water heater.'), true);
    check('and Ava goes on', has(o.say, 'symptoms'), true);
    const d = brain.getData();
    check('the likely system is stored as a guess', [d.details.systemType, d.details.systemTypeUncertain], ['boiler or water heater', true]);
    check('the description reaches the office', d.notes.some((n) => n.startsWith('caller described the system') && n.includes('cylinder')), true);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')] }, { fields: [f('system_type', 'unknown')] }, { fields: [] }]);
    await brain.handle('My heat is acting up.');
    let o = await brain.handle('I have no idea.');
    check('"no idea" gets the helping question', has(o.say, 'vents'), true);
    o = await brain.handle('No vents, we have baseboards.');
    check('baseboards is a boiler, said with the caller\'s own clue', [has(o.say, 'Okay. With baseboard heat, that means you have a boiler.'), brain.getData().details.systemType], [true, 'boiler']);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')] }, { flags: ['declined'] }, { flags: ['declined'] }]);
    await brain.handle('My heat is acting up.');
    await brain.handle("I don't know.");
    const o = await brain.handle("I really don't know.");
    check('still unsure: Ava moves on, once', [has(o.say, 'the team can sort that out'), has(o.say, 'symptoms'), brain.getData().details.systemType], [true, true, 'unknown']);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')] }, { fields: [f('system_type', 'furnace')] }]);
    await brain.handle('My heat is acting up.');
    const o = await brain.handle("I'm not sure, I think it's a furnace.");
    check('a caller who names it, even unsure, is not quizzed', [has(o.say, 'vents'), brain.getData().details.systemType], [false, 'furnace']);
  }

  {
    // Call 2802: the answer arrived as two turns, and the second (a question) cut the helping question off.
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')] }, { flags: ['unclear'] }, { flags: ['unclear'] }, { fields: [] }]);
    await brain.handle("I'm having an HVAC issue.");
    let o = await brain.handle("I'm not too sure.");
    check('unsure: the helping question', has(o.say, 'narrow it down'), true);
    o = await brain.handle('What are some examples of what it might be?');
    check('a question is answered, not filed as a description', [has(o.say, 'Common ones are a furnace'), has(o.say, 'vents'), has(o.say, 'pass that description')], [true, true, false]);
    check('nothing is noted or stored yet', [brain.getData().details.systemType, brain.getData().notes.length], [null, 0]);
    o = await brain.handle('Oh, vents, in the floor.');
    check('then the real answer is taken', [has(o.say, 'forced-air'), has(o.say, 'symptoms')], [true, true]);
  }

  console.log('\n🧪 Descriptions of every kind of system are matched to the likely one');
  {
    const rows = [
      ['it looks like this large cylinder, it is gray, and has pipes coming out of it', '', 'boiler or water heater'],
      ['there are vents in the floor', 'no heat', 'furnace'],
      ['air comes out of the vents in the ceiling', 'not cooling', 'central air'],
      ['yeah air blows out of vents', '', 'forced-air system'],
      ['we have those old radiators that hiss', '', 'boiler'],
      ['no vents, we have baseboards along the walls', '', 'boiler'],
      ['the pipes bang when it comes on', 'no heat', 'boiler'],
      ['the floors are heated', '', 'boiler'],
      ['it is a white unit up on the wall with a remote', '', 'mini split'],
      ['there is one in each room near the ceiling', 'not cooling', 'mini split'],
      ['it is the big box outside with a fan on top', 'not cooling', 'central air'],
      ['there is a unit outside next to the house and it does both heat and cooling', '', 'heat pump'],
      ['the thing outside by the side of the house', '', 'central air or heat pump'],
      ['it is on the roof of the building', '', 'rooftop unit'],
      ['it sits in the bedroom window', 'not cooling', 'window air conditioner'],
      ['it is the little screen on the wall where you set the temperature', '', 'thermostat'],
      ['a big metal box in the basement with a filter you slide in', 'no heat', 'furnace'],
      ['a big metal box in the basement', 'no heat', 'furnace or boiler'],
      ['it is in the attic, a big metal unit', 'not cooling', 'air handler'],
      ['it has a pilot light', '', 'furnace or boiler'],
      ['we have an oil tank in the basement', '', 'furnace or boiler'],
      ['it is the tank that makes the hot water for the shower', '', 'water heater'],
      ['I do not know, it is just the heat', '', null],
      ['it is a fireplace insert', '', null],
      ['honestly no idea', '', null],
      ['it runs all year round', '', null],
    ];
    for (const [text, ctx, want] of rows) {
      const g = systemFromDescription(text, ctx);
      check(`"${text}"${ctx ? ` (${ctx})` : ''}`, g ? g.type : null, want);
    }
  }

  console.log('\n🧪 "Yes." then "That\'s all correct?" as two turns does not end the call without the closing question (call 2803)');
  {
    const up = { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'today'), f('severity', 'completely out'), f('availability', 'mornings'), f('first_name', 'Tim'), f('last_name', 'Harper'), f('phone', '9735550177')] };
    for (const [tail, read] of [["That's all correct?", { flags: ['unclear'] }], ['Mhm the the', { flags: ['unclear'] }]]) {
      const { brain } = liveBrain([up, { fields: [f('email', 'tim@example.com')] }, { fields: [f('street', '9 Oak Street'), f('city', 'Bloomfield'), f('zip', '07003')] }, { flags: ['yes'] }, read, { flags: ['no'] }]);
      await brain.handle('My furnace has no heat since today, completely out, mornings are good, Tim Harper, 973-555-0177.');
      await brain.handle('tim at example dot com');
      let o = await brain.handle('9 Oak Street, Bloomfield, 07003.');
      check('read-back', has(o.say, 'Tim Harper'), true);
      o = await brain.handle('Yes.');
      check('asks if there is anything else', has(o.say, 'anything else'), true);
      o = await brain.handle(tail, { overlap: true });
      check(`"${tail}" over the question: call not ended, Ava still asks`, [Boolean(o.say || o.nudge || o.wait), Boolean(o.end), has(o.say || '', 'Thanks for calling')], [true, false, false]);
      o = await brain.handle("No, that's it.");
      check('then the goodbye', has(o.say, 'Thanks for calling'), true);
    }
  }

  console.log('\n🧪 A read-back cut off in its first words is read again in full, whatever the caller said over it (call 2811)');
  {
    const up = { fields: [f('intent', 'hvac_service'), f('system_type', 'mini split'), f('symptoms', 'not cooling'), f('start_time', 'last week'), f('severity', 'still running'), f('availability', 'Monday'), f('first_name', 'Carla'), f('last_name', 'Dunn'), f('phone', '9735550173')] };
    const { brain } = liveBrain([up, { fields: [f('email', 'carla@example.com')] }, { fields: [f('street', '3 Bay Avenue'), f('city', 'Bloomfield'), f('zip', '07003')] },
      { fields: [f('symptoms', 'not cooling'), f('system_type', 'mini split')], flags: ['hold_on'] }, { flags: ['yes'] }, { flags: ['yes'] }]);
    await brain.handle("My mini split isn't cooling since last week, still running, Monday is good, Carla Dunn, 973-555-0173.");
    await brain.handle('carla at example dot com');
    let o = await brain.handle('3 Bay Avenue, Bloomfield, 07003.');
    check('read-back', has(o.say, 'Carla Dunn'), true);
    {
      const b2 = liveBrain([up, { fields: [f('email', 'carla@example.com')] }, { fields: [f('street', '3 Bay Avenue'), f('city', 'Bloomfield'), f('zip', '07003')], reply: "I don't have a way to confirm that from here, but the team will verify it when they call." }]).brain;
      await b2.handle("My mini split isn't cooling since last week, still running, Monday is good, Carla Dunn, 973-555-0173.");
      await b2.handle('carla at example dot com');
      const r = await b2.handle('The address is 3 Bay Avenue, Bloomfield, New Jersey 07003. Is that correct?');
      check('"Is that correct?" after an answer gets the read-back, not an improvised reply', [has(r.say, 'confirm that from here'), has(r.say, '3 Bay Avenue')], [false, true]);
    }
    o = await brain.handle("No. That's it. Thanks. My mini split isn't cooling. Could you confirm that you've got the address and details correct so far?", { interruptedRecap: 'early', overlap: true });
    check('the whole read-back again, not two fields', [has(o.say, 'Carla Dunn'), has(o.say, '3 Bay Avenue'), Boolean(o.recap)], [true, true, true]);
    o = await brain.handle('Yes.', { interruptedRecap: 'early', overlap: true });
    check('a yes over the start of it is not a confirmation either', has(o.say, '3 Bay Avenue'), true);
    o = await brain.handle("Yes, that's right.");
    check('heard in full and confirmed: the closing question', has(o.say, 'anything else'), true);
  }

  console.log('\n🧪 A phone number the model miscounted is read from the words; a whole name spelled in one run stays two names (calls 2806, 2807, 2809)');
  {
    let { brain } = liveBrain([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'last night'), f('severity', 'completely out'), f('availability', 'any weekday after 3'), f('first_name', 'Derek'), f('last_name', 'Olson'), f('street', '48 Laurel Avenue'), f('city', 'Livingston'), f('zip', '07039'), f('phone', '9735555016'), f('email', 'derek.olson@example.com')] }]);
    const o = await brain.handle("Yeah. Hi. It's Derek Olson at forty eight Laurel Avenue in Livingston o seven zero three nine. My number is nine seven three five five five zero one six one. Email is derek dot olson at example dot com. The furnace quit last night, completely out, no heat at all. And I'm around any weekday after three.");
    check('the number is taken from the words', brain.getData().phone, '973-555-0161');
    check('the email keeps its dot', brain.getData().email, 'derek.olson@example.com');
    check('and the phone is not asked for again', has(o.say, 'phone number'), false);
    ({ brain } = liveBrain([{ fields: [f('intent', 'hvac_service'), f('system_type', 'mini split'), f('symptoms', 'not cooling'), f('start_time', 'last week'), f('severity', 'still running'), f('availability', 'Monday')] }, { fields: [f('first_name', 'Carla'), f('last_name', 'Dunn')], flags: ['yes'] }]));
    await brain.handle("My mini split isn't cooling since last week, still running, Monday is good.");
    await brain.handle("Sure. My name is Carla Dunn. That's c a r l a d u n n. Does that sound right?");
    check('Carla Dunn, not Carladunn', [brain.getData().firstName, brain.getData().lastName], ['Carla', 'Dunn']);
  }

  console.log('\n🧪 A plainly spoken email the model got wrong is read from the words, not asked for again (call 2800)');
  {
    const up = { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'today'), f('severity', 'completely out'), f('availability', 'mornings'), f('first_name', 'Tim'), f('last_name', 'Harper'), f('phone', '9735550177')] };
    const first = 'My furnace has no heat since today, completely out, mornings are good, Tim Harper, 973-555-0177.';
    let { brain } = liveBrain([up, { fields: [f('email', 'tharper@example.com')] }]);
    await brain.handle(first);
    let o = await brain.handle("It's tim harper at example dot com.");
    check("the address is taken from the caller's words", brain.getData().email, 'timharper@example.com');
    check('and Ava goes on to the address', has(o.say, 'service address'), true);
    ({ brain } = liveBrain([up, { fields: [f('email', 'jt88@proton.com')] }]));
    await brain.handle(first);
    o = await brain.handle('j underscore tran eighty eight at proton mail dot com');
    check('an address with numbers said as words is not guessed at', [brain.getData().email, has(o.say, 'email')], [null, true]);
  }

  console.log('\n🧪 The rules, in the old order');
  console.log('🧪 A plain no-heat call: nothing asked twice, read-back, goodbye');
  {
    const { brain, used } = brainWith([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'this morning'), f('severity', 'completely out')] },
      { fields: [f('email', 'maria@example.com')] },
      { fields: [f('street', '14 Elm Street'), f('city', 'Montclair'), f('state', 'NJ'), f('zip', '07042')] },
      { fields: [f('availability', 'weekday mornings')] },
    ]);
    let o = await brain.handle("Hi, my furnace stopped working this morning and there's no heat at all, it's completely out.");
    check('first reply is the safety question', has(o.say, 'any smoke, gas smell, or sparks'), true);
    o = await brain.handle("No, there's no smoke, gas smell, or sparks.");
    check('a denial that repeats the words is all clear', has(o.say, 'first and last name'), true);
    o = await brain.handle('Maria Lopez.');
    check('then the phone', has(o.say, 'phone number'), true);
    o = await brain.handle("It's 973-555-0100.");
    check('a plain name and ten digits need no model call (1 read so far)', used(), 1);
    check('then the email', has(o.say, 'email'), true);
    o = await brain.handle('maria at example dot com');
    check('system, symptoms, start and severity were given up front: straight to the address', has(o.say, 'service address'), true);
    o = await brain.handle('14 Elm Street, Montclair, New Jersey 07042.');
    check('then availability', has(o.say, 'days and times'), true);
    o = await brain.handle('Weekday mornings.');
    check('then the read-back', o.recap === true && has(o.say, 'Name: Maria Lopez.') && has(o.say, 'Phone: 973-555-0100.') && has(o.say, 'Address: 14 Elm Street, Montclair, New Jersey 07042.'), true);
    check('issue is not doubled', has(o.say, 'System: furnace. Issue: no heat, completely out.'), true);
    o = await brain.handle("Yes, that's all correct.");
    check('yes moves to anything else', o.say, CLOSE.anything_else);
    o = await brain.handle("No, that's it, thank you.");
    check('and the goodbye ends the call', [o.say, o.end], [CLOSE.goodbye, true]);
    const d = brain.getData();
    check('stored fields', [d.intent, d.firstName, d.lastName, d.phone, d.email, d.address, d.city, d.state, d.zip, d.availability], ['hvac_service', 'Maria', 'Lopez', '973-555-0100', 'maria@example.com', '14 Elm Street', 'Montclair', 'NJ', '07042', 'weekday mornings']);
    check('office summary', d._brainSummary, 'Furnace: no heat; completely out; started this morning.');
    check('details confirmed', d._detailsConfirmed, true);
  }

  console.log('\n🧪 Only what the caller said is stored');
  {
    const { brain } = brainWith([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'not heating well'), f('severity', 'still running'), f('system_age', 'about 25 years'), f('first_name', 'David')] },
    ]);
    await brain.handle('Hi, my furnace is not heating well, it was here when we bought the place in ninety eight.');
    const d = brain.getData();
    check('severity nobody stated is dropped', d.details.severity, null);
    check('an age worked out from a year is dropped', d.details.systemAge, null);
    check('a first name nobody said is dropped', d.firstName, null);
    check('what was said is kept', [d.details.systemType, d.details.symptoms], ['furnace', 'not heating well']);
  }
  {
    const g = grounding('my email is david cohen at example dot com');
    check('a name inside an email address is not a spoken name', g.name('David'), false);
    check('a spelled name is found', grounding('V A N space C A U W E N B E R G E').name('Van Cauwenberge'), true);
    check('title case for a lower-case name', titleName("kevin o'brien"), "Kevin O'Brien");
    check('email spelled after a correction', spelledEmail('j_tran88@protonmail.com'), 'j, underscore, t, r, a, n, 8, 8, at protonmail dot com');
  }

  console.log('\n🧪 Corrections at the read-back');
  {
    const { brain } = brainWith([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'central air'), f('symptoms', 'not cooling'), f('start_time', 'on Sunday'), f('severity', 'still running')] },
      { flags: ['no_email'] },
      { fields: [f('street', '18 Cedar Lane'), f('city', 'Summit'), f('zip', '07901')] },
      { fields: [f('availability', 'Friday mornings')] },
      { fields: [f('phone', '9735550175')] },
    ]);
    await brain.handle("My central air isn't cooling since Sunday, it's still running though.");
    await brain.handle('No.');
    await brain.handle('Nina Alvarez.');
    await brain.handle('973-555-0115.');
    await brain.handle("I don't have one.");
    await brain.handle('18 Cedar Lane, Summit, 07901.');
    let o = await brain.handle('Friday mornings.');
    check('read-back reached', o.recap, true);
    o = await brain.handle('Actually the phone number is wrong, it should be 973-555-0175.');
    check('only the fixed item is read back', o.say, 'Got it. The phone is 973-555-0175. Is everything else correct?');
    check('and it is stored', brain.getData().phone, '973-555-0175');
    o = await brain.handle('Yes.');
    check('then anything else', o.say, CLOSE.anything_else);
  }

  console.log('\n🧪 Safety');
  {
    const { brain } = brainWith([{ fields: [f('intent', 'hvac_service')] }, { flags: ['hazard_now'] }]);
    await brain.handle('My furnace went out.');
    const o = await brain.handle('Yes, I do smell gas down there.');
    check('gas smell ends the call with the 911 line', [o.say, o.end], [SAFETY.emergency_response, true]);
    check('and is marked as a safety risk', brain.getData().isSafetyRisk, true);
  }
  {
    const { brain } = brainWith([{ fields: [f('intent', 'hvac_service')] }, { flags: ['hazard_unsure'] }]);
    await brain.handle("My furnace won't ignite.");
    let o = await brain.handle("Well, there was kind of a burning smell earlier, but it's gone now.");
    check('a hedged answer gets one plain follow-up, not 911', o.say, 'Just to be safe, is there any smoke, gas smell, or sparks right now?');
    o = await brain.handle('No, nothing right now.');
    check('a clear no then carries on', has(o.say, 'first and last name'), true);
    check('and the office sees the mention', brain.getData()._brainSummary.includes('possible hazard mentioned'), true);
  }
  {
    const { brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'not heating well')] }, { flags: ['hazard_now'] }]);
    await brain.handle("My furnace isn't heating very well.");
    await brain.handle('No, nothing like that.');
    await brain.handle('Sharon Pike.');
    const o = await brain.handle('Hold on, the carbon monoxide alarm in the hallway just started beeping.');
    check('a carbon monoxide alarm later in the call still ends it with the 911 line', [o.say, o.end], [SAFETY.emergency_response, true]);
  }
  {
    const { brain } = brainWith([{ fields: [f('intent', 'hvac_service')], flags: ['hazard_now'] }]);
    const o = await brain.handle("My furnace is completely out and it's an emergency, we have no heat.");
    check('"completely out" and "emergency" are not a hazard', has(o.say, 'any smoke, gas smell, or sparks'), true);
  }

  console.log('\n🧪 Transfers, wrong numbers and hang-ups need the caller to say so');
  {
    const { brain } = brainWith([{ fields: [f('intent', 'membership')], flags: ['wants_human'], reply: 'The team will go over pricing.' }]);
    const o = await brain.handle('Hi, how much is your maintenance plan for a generator?');
    check('a price question is not a transfer, even if the model says so', o.transfer, undefined);
    check('and the plan price comes from the price list', has(o.say, 'The Generator Service Plan is $275 a year.'), true);
  }
  {
    const { brain } = brainWith([{ flags: [] }]);
    const o = await brain.handle('Can I just talk to a real person please?');
    check('asking for a person transfers', [o.say, o.transfer], ['Sure, one moment while I connect you.', true]);
  }
  {
    const { brain } = brainWith([]);
    const o = await brain.handle('Hello? Hello, is anybody there?');
    check('"is anybody there" is a greeting, not a transfer', [o.say, o.transfer], ['Hi there, what can I help you with today?', undefined]);
  }
  {
    const { brain } = brainWith([{ flags: ['cancel'] }]);
    const o = await brain.handle('My furnace is out, I need someone.');
    check('a cancel flag without the words does not end the call', o.end, undefined);
  }
  {
    const { brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'not cooling')] }, { flags: ['cancel'] }]);
    await brain.handle("My AC isn't cooling.");
    await brain.handle('No.');
    await brain.handle('Megan Doyle.');
    await brain.handle('973-555-0110.');
    const o = await brain.handle('You know what, never mind, my husband just got it working.');
    check('"never mind" ends without promising a call', [has(o.say, 'in touch'), o.end], [false, true]);
    check('and the call is not marked confirmed', brain.getData()._detailsConfirmed, false);
  }

  console.log('\n🧪 Waiting, repeating, silence');
  {
    const { brain, used } = brainWith([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'not heating')] }, { fields: [f('phone', '9735550187')] }]);
    await brain.handle("My furnace isn't heating the house.");
    await brain.handle('No.');
    let o = await brain.handle('Sure.');
    check('"Sure." before the answer: Ava waits', o, { wait: true });
    await brain.handle("It's Andre Mitchell.");
    o = await brain.handle("It's 973, uh, hold on.");
    check('"hold on": she says take your time', o.say, 'Sure, take your time.');
    o = await brain.handle('Sorry. 973-555-0187.');
    check('and the pieces are read together', brain.getData().phone, '973-555-0187');
    const n = used();
    o = await brain.handle('What was that, dear?');
    check('"what was that?" repeats the question without a model call', [has(o.say, 'email'), used()], [true, n]);
  }
  {
    const { brain } = brainWith([]);
    check('first silence after the greeting', brain.onSilence(1).say, 'Hi there, what can I help you with today?');
    check('second silence', has(brain.onSilence(2).say, "If you're there"), true);
    const o = brain.onSilence(3);
    check('third silence hangs up', [has(o.say, "I'll hang up for now"), o.end], [true, true]);
  }

  console.log('\n🧪 When the model is unreachable');
  {
    const { brain } = brainWith([new Error('timeout'), new Error('timeout'), new Error('timeout')]);
    let o = await brain.handle('My furnace is out.');
    check('the call carries on with patterns', typeof o.say, 'string');
    o = await brain.handle('Something else entirely.');
    o = await brain.handle('And again.');
    check('three failures in a row offer a transfer', has(o.say, 'transfer you to a team member'), true);
    o = await brain.handle('Yes please.');
    check('and yes takes it', o.transfer, true);
  }

  console.log('\n🧪 Spelling the last name: asked only when the name is not a common one');
  {
    // A common name: no spelling question.
    let { brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }]);
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    let o = await brain.handle('John Smith.');
    check('Smith is not asked to spell', has(o.say, 'phone number') && !has(o.say, 'spell'), true);

    // A name the transcriber got wrong: asked once, the letters win, and they are read back.
    ({ brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }]));
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    o = await brain.handle('Priya Ayar.');
    check('an uncommon last name is asked to be spelled', has(o.say, 'Could you spell your last name'), true);
    check('the relay is told a spelling is pending', brain.slot(), 'name_spelling');
    o = await brain.handle('I, Y, E, R.');
    check('a short thanks, no letters read back, then the phone question', [o.say.startsWith('Thank you. '), has(o.say, 'I, Y, E, R'), has(o.say, 'phone number')], [true, false, true]);
    check('the spelled name is stored', brain.getData().lastName, 'Iyer');
    o = await brain.handle('No, it is I, Y, A, R.');
    check('a correction right after the read-back is taken', [brain.getData().lastName, has(o.say, "that's I, Y, A, R."), has(o.say, 'phone number')], ['Iyar', true, true]);
    o = await brain.handle('973-555-0100.');
    check('and the call carries on', has(o.say, 'email'), true);

    // Two words, spelled without saying "space": the space goes where it was heard.
    ({ brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }, { fields: [f('first_name', 'Tim'), f('last_name', 'Van Cowenberg')] }]));
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    o = await brain.handle("Yeah it's Tim, last name Van Cowenberg.");
    check('a two-word last name is asked to be spelled', has(o.say, 'Could you spell your last name'), true);
    o = await brain.handle('V as in Victor, A, N, C, A, U, W, E, N, B, E, R, G, E.');
    check('Van Cauwenberge', brain.getData().lastName, 'Van Cauwenberge');

    // Already spelled in the same breath: not asked again.
    ({ brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }, { fields: [f('first_name', 'Priya'), f('last_name', 'Iyer')] }]));
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    o = await brain.handle("It's Priya Iyer, that's I Y E R.");
    check('a name spelled up front is not asked about', has(o.say, 'phone number') && !has(o.say, 'spell'), true);

    // The caller will not spell it: asked twice at most, then a note for the office.
    ({ brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }, {}, {}]));
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    await brain.handle('Marek Wojciechowski.');
    o = await brain.handle('Just how it sounds.');
    check('asked once more', has(o.say, 'one letter at a time'), true);
    o = await brain.handle('I really could not tell you right now.');
    check('then Ava moves on', has(o.say, 'phone number'), true);
    check('the name as heard is kept', brain.getData().lastName, 'Wojciechowski');
    check('and the office is told', /last name was not spelled/.test(JSON.stringify(brain.getData())), true);

    // The model reads a spelling the pattern could not.
    ({ brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }, { fields: [f('last_name', 'Nwosu')] }]));
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    await brain.handle('Chidi Nosu.');
    o = await brain.handle('Okay so it starts with an N then W then O S U.');
    check('a spelling read by the model is stored', [brain.getData().lastName, has(o.say, 'Thank you.')], ['Nwosu', true]);
  }

  console.log('\n🧪 Spelling: a correction said with the next answer; a spelled name survives the read-back');
  {
    let { brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }]);
    await brain.handle('My furnace has no heat.');
    await brain.handle('No, none of that.');
    await brain.handle('Chidi Nosu.');
    await brain.handle('N, W, O, S, O.');
    let o = await brain.handle('No, it is N, W, O, S, U. My phone number is 973-555-0155.');
    check('the fix and the phone number are both taken', [brain.getData().lastName, brain.getData().phone], ['Nwosu', '973-555-0155']);
    check('Ava says the letters once more and moves on', has(o.say, "Sorry, that's N, W, O, S, U.") && has(o.say, 'email'), true);

    ({ brain } = brainWith([
      { fields: [f('intent', 'membership')] },
      { fields: [f('first_name', 'Tim'), f('last_name', 'Van Cowenberg')] },
      { fields: [f('email', 'tim@example.com')] },
      { fields: [f('coverage_type', 'yearly')] },
      { fields: [f('system_count', '1')] },
      { fields: [f('street', '8 Orchard Road'), f('city', 'Chatham'), f('zip', '07928')] },
      { fields: [f('availability', 'Friday morning')] },
      { fields: [f('last_name', 'Van Cowenberg')] },
      { fields: [f('last_name', 'Smith')] },
    ]));
    await brain.handle('I want to sign up for the maintenance plan.');
    await brain.handle('Tim, last name Van Cowenberg.');
    await brain.handle('V, A, N, space, C, A, U, W, E, N, B, E, R, G, E.');
    await brain.handle('973-555-0119.');
    await brain.handle('tim at example dot com');
    await brain.handle('Yearly billing please.');
    await brain.handle('Just the one system.');
    await brain.handle('8 Orchard Road, Chatham, 07928.');
    o = await brain.handle('Friday morning.');
    // Spelled, never pronounced: the voice took on the name's accent for the rest of the read-back (Tim's calls of Nov 18 and Dec 11 2026).
    check('the read-back spells the surname and never pronounces it', [has(o.say, 'Name: Tim, last name spelled V, A, N, then C, A, U, W, E, N, B, E, R, G, E.'), has(o.say, 'Cauwenberge'), has(o.say, 'as you spelled it')], [true, false, false]);
    o = await brain.handle('The last name is Van Cowenberg.');
    check('the name said aloud again does not replace the spelling', brain.getData().lastName, 'Van Cauwenberge');
    check('Ava says how she has it spelled', [has(o.say, 'last name spelled V, A, N, then C, A, U'), has(o.say, 'Cauwenberge')], [true, false]);
    o = await brain.handle('Actually put it under Smith, my wife’s name.');
    check('a different name is still a correction', brain.getData().lastName, 'Smith');
  }

  console.log('\n🧪 An email said as words follows the spelled last name');
  {
    const { brain } = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'no cooling')] },
      { fields: [f('first_name', 'Ramesh'), f('last_name', 'Iyer')] },
      { fields: [f('email', 'ramesh.ayer@example.com')] },
    ]);
    await brain.handle('My AC is not cooling.');
    await brain.handle('No, none of that.');
    await brain.handle('My first name is Ramesh, and the last name is Iyer. I, Y, E, R.');
    await brain.handle('973-555-0211.');
    await brain.handle('The email is ramesh dot ayer at example dot com.');
    check('the email takes the spelled last name', brain.getData().email, 'ramesh.iyer@example.com');
    const { alignEmailToName } = require('./name-spelling');
    check('an initial plus the name is left alone', alignEmailToName('mlopez@example.com', ['Lopez']), 'mlopez@example.com');
    check('an unrelated address is left alone', alignEmailToName('sales@acme.com', ['Ames']), 'sales@acme.com');
  }

  console.log('\n🧪 An email Ava cannot trust as heard is spelled by the caller');
  {
    const { emailIsPlain, parseEmailSpelling } = require('./email-spelling');
    check('everyday names are not asked about', emailIsPlain('john.smith@gmail.com', 'john dot smith at gmail dot com'), true);
    check('an initial and a common surname are not asked about', emailIsPlain('j_tran88@protonmail.com', 'j underscore tran eighty eight at proton mail dot com'), true);
    check('two names run together are not asked about', emailIsPlain('marialopez@example.com', 'maria lopez at example dot com'), true);
    check('an unusual name said as a word is asked about', emailIsPlain('ramish.ayer@example.com', 'ramish dot ayer at example dot com'), false);
    check('an unusual name already spelled is not asked about', emailIsPlain('dkowalski@example.com', 'd k o w a l s k i at example dot com'), true);
    check('the spelled last name is trusted', emailIsPlain('priya.iyer@example.com', 'priya dot iyer at example dot com', 'Iyer'), false);
    check('the spelled last name with a common first name is trusted', emailIsPlain('maria.iyer@example.com', 'maria dot iyer at example dot com', 'Iyer'), true);
    check('letters and a dot', parseEmailSpelling('R, A, M, E, S, H, dot, I, Y, E, R.', 'ramish.ayer@example.com'), 'ramesh.iyer');
    check('spelled straight through keeps the dot where it was heard', parseEmailSpelling('Sure. R A M E S H I Y E R.', 'ramish.ayer@example.com'), 'ramesh.iyer');
    check('only the hard part spelled', parseEmailSpelling('I, Y, E, R.', 'ramesh.ayer@example.com'), 'ramesh.iyer');
    check('a word next to its own spelling, and digits', parseEmailSpelling('D as in dog, Kowalski, K-O-W-A-L-S-K-I, seven two.', 'dkowalsky72@example.com'), 'dkowalski72');
    check('the whole address spelled: the part before the at', parseEmailSpelling('r-a-m-e-s-h dot i-y-e-r at example dot com', 'ramish.ayer@example.com'), 'ramesh.iyer');
    check('only the first part spelled: the rest of the address stays', parseEmailSpelling('R-A-M-E-S-H.', 'ramesh.iyer@example.com'), 'ramesh.iyer');
    check('only the first part spelled, and it was heard wrong', parseEmailSpelling('R, A, M, E, S, H.', 'ramish.iyer@example.com'), 'ramesh.iyer');
    check('a sentence is not a spelling', parseEmailSpelling('It is just how it sounds.', 'ramish.ayer@example.com'), null);

    const { brain } = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'no cooling')] },
      { fields: [f('first_name', 'Ramish'), f('last_name', 'Iyer')] },
      { fields: [f('email', 'ramish.ayer@example.com')] },
    ]);
    await brain.handle('My AC is not cooling.');
    await brain.handle('No, none of that.');
    await brain.handle('My first name is Ramish, and the last name is Iyer. I, Y, E, R.');
    await brain.handle('973-555-0211.');
    let o = await brain.handle('The email is ramish dot ayer at example dot com.');
    check('Ava asks for the spelling', has(o.say, 'spell the part before the at sign'), true);
    check('the relay is told an email spelling is pending', brain.slot(), 'email_spelling');
    o = await brain.handle('R, A, M, E, S, H, dot, I, Y, E, R.');
    check('the email is stored as spelled', brain.getData().email, 'ramesh.iyer@example.com');
    check('the first name follows the spelling', brain.getData().firstName, 'Ramesh');
    check('Ava thanks the caller and moves on', has(o.say, 'Thank you.') && !has(o.say, 'spell'), true);
  }

  console.log('\n🧪 An everyday email is not spelled, and a caller who will not spell is not pressed');
  {
    const a = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'no cooling')] },
      { fields: [f('email', 'maria.lopez@gmail.com')] },
    ]);
    await a.brain.handle('My AC is not cooling.');
    await a.brain.handle('No, none of that.');
    await a.brain.handle('Maria Lopez.');
    await a.brain.handle('973-555-0211.');
    let o = await a.brain.handle('maria dot lopez at gmail dot com.');
    check('no spelling question for maria.lopez', has(o.say, 'spell'), false);

    const b = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'no cooling')] },
      { fields: [f('email', 'zbigniew@example.com')] },
      { fields: [], flags: ['unclear'] },
      { fields: [], flags: ['declined'] },
    ]);
    await b.brain.handle('My AC is not cooling.');
    await b.brain.handle('No, none of that.');
    await b.brain.handle('Maria Lopez.');
    await b.brain.handle('973-555-0211.');
    o = await b.brain.handle('zbigniew at example dot com.');
    check('an unusual address is asked about', has(o.say, 'spell the part before the at sign'), true);
    o = await b.brain.handle('It is just how it sounds.');
    o = await b.brain.handle('I would rather not.');
    check('Ava moves on', has(o.say, 'spell'), false);
    check('the email is kept as heard', b.brain.getData().email, 'zbigniew@example.com');
  }

  console.log('\n🧪 A caller who spells without being asked: the letters win, whatever the model read');
  {
    const { nameFromSpelling, spelledEmailIn, spellingRuns } = require('./unprompted-spelling');
    const TIM = 'Tim Van Cowenberg. V, A, N, C, A, U, W, E, N, B, E, R, G, E.';
    check('"Tim Van" + "Cowenberg" is put right', nameFromSpelling(TIM, 'Tim Van', 'Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('heard right, spelled straight through', nameFromSpelling(TIM, 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('nothing read by the model', nameFromSpelling(TIM, '', ''), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('only the hard word spelled', nameFromSpelling('Tim Van Cowenberg. C, A, U, W, E, N, B, E, R, G, E.', 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('letters written as capitals', nameFromSpelling('Tim Van Cowenberg. VAN CAUWENBERGE.', 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('hyphens between the letters', nameFromSpelling("It's Tim Van Cowenberg, that's V-A-N C-A-U-W-E-N-B-E-R-G-E.", 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('a letter written as a word', nameFromSpelling('Tim Van Cowenberg. V, A, N, C, A, you, W, E, N, B, E, R, G, E.', 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('a two-word first name stays whole', nameFromSpelling('Mary Ann Kovalchik, K, O, W, A, L, C, Z, Y, K.', 'Mary Ann', 'Kovalchik'), { first: 'Mary Ann', last: 'Kowalczyk', spelledLast: true });
    check('both names spelled', nameFromSpelling('Shavon Nguyen Okafor. First name is S, I, O, B, H, A, N. Last name N, G, U, Y, E, N, hyphen, O, K, A, F, O, R.', 'Shavon', 'Nguyen Okafor'), { first: 'Siobhan', last: 'Nguyen-Okafor', spelledLast: true });
    check('first name spelled, then the last', nameFromSpelling('My name is Tim, T-I-M, Van Cowenberg, V-A-N-C-A-U-W-E-N-B-E-R-G-E.', 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    check('an apostrophe', nameFromSpelling("Kevin O'Shaughnessy. O, apostrophe, S, H, A, U, G, H, N, E, S, S, Y.", 'Kevin', 'Oshawnessy'), { first: 'Kevin', last: "O'Shaughnessy", spelledLast: true });
    check('a spelling that has only begun changes nothing yet', nameFromSpelling('Tim Van Cowenberg. V, A, N.', 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cowenberg', spelledLast: false });
    check('the letters said twice are taken once', nameFromSpelling('Tim Van Cowenberg. C, A, U, W, E, N, B, E, R, G, E. C, A, U, W, E, N, B, E, R, G, E.', 'Tim', 'Van Cowenberg'), { first: 'Tim', last: 'Van Cauwenberge', spelledLast: true });
    {
      const { parseSpelling } = require('./name-spelling');
      check('asked to spell: the letters said twice are taken once', parseSpelling('V, A, N. C, A, U, W, E, N, B, E, R, G, E. C, A, U, W, E, N, B, E, R, G, E.', 'Van Cowenberg'), 'Van Cauwenberge');
      check('a name that repeats itself is left alone', parseSpelling('T, I, N, T, I, N.', 'Tintin'), 'Tintin');
      const p = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'leak')] }]);
      await p.brain.handle('My boiler is leaking.');
      await p.brain.handle('No, none of that.');
      await p.brain.handle('Tim Van Cowenberg.');
      await p.brain.handle('C, A, U, W, E, N, B, E, R, G, E.');
      check('asked to spell, only the hard word spelled: "Van" stays', p.brain.getData().lastName, 'Van Cauwenberge');
    }
    check('"my A C is out" is not a spelling', spellingRuns('Hi, my A C is out and the HVAC guy never came.').length, 0);
    check('no letters, nothing to do', nameFromSpelling('Maria Lopez.', 'Maria', 'Lopez'), null);

    check('an address spelled straight through', spelledEmailIn("It's T, V, A, N, C, A, U, W, E, N, B, E, R, G, E at gmail dot com."), 'tvancauwenberge@gmail.com');
    check('the word, then its letters', spelledEmailIn('Tim dot Van Cowenberg, V A N C A U W E N B E R G E, at gmail dot com.'), 'tim.vancauwenberge@gmail.com');
    check('letters, a dot and digits', spelledEmailIn('Sure, it is r a m e s h dot i y e r eight two at outlook dot com.'), 'ramesh.iyer82@outlook.com');
    check('"D as in dog"', spelledEmailIn('D as in dog, K, O, W, A, L, C, Z, Y, K, seven two, at gmail dot com.'), 'dkowalczyk72@gmail.com');
    check('letters in the part after the at', spelledEmailIn('S, I, O, B, H, A, N at okafor dash H, V, A, C dot com.'), 'siobhan@okafor-hvac.com');
    check('a pause before the at', spelledEmailIn('M, B, R, Z, E, Z, I, N, S, K, I. At comcast dot net.'), 'mbrzezinski@comcast.net');
    check('an address said as words is left to the reader', spelledEmailIn('maria dot lopez at gmail dot com'), null);

    // The model files "Tim Van" as the first name and keeps the heard surname: the letters still win.
    const a = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'rattling noise')] },
      { fields: [f('first_name', 'Tim Van'), f('last_name', 'Cowenberg')] },
    ]);
    await a.brain.handle('My furnace is making a rattling noise.');
    await a.brain.handle('No, none of that.');
    let o = await a.brain.handle(TIM);
    check('first name is Tim', a.brain.getData().firstName, 'Tim');
    check('last name is as spelled', a.brain.getData().lastName, 'Van Cauwenberge');
    check('Ava does not ask for a spelling she already has', has(o.say, 'spell'), false);
    check('Ava goes on to the phone number', has(o.say, 'phone number'), true);
    await a.brain.handle('973-555-0127.');
    // The address is spelled without being asked: no model read is left for this turn, and none is needed.
    o = await a.brain.handle("It's T, V, A, N, C, A, U, W, E, N, B, E, R, G, E at gmail dot com.");
    check('the email is as spelled', a.brain.getData().email, 'tvancauwenberge@gmail.com');
    check('Ava does not ask for the email again', has(o.say, 'spell') || has(o.say, 'email'), false);
    check('no model read was used for the spelled address', a.used(), 2);

    // The model reads a spelled address wrong: the letters still win.
    const b = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'rattling noise')] },
      { fields: [f('email', 'rameshiyer82@outlook.com'), f('availability', 'weekday mornings')] },
    ]);
    await b.brain.handle('My furnace is making a rattling noise.');
    await b.brain.handle('No, none of that.');
    await b.brain.handle('Maria Lopez.');
    await b.brain.handle('973-555-0127.');
    o = await b.brain.handle('Sure, it is r a m e s h dot i y e r eight two at outlook dot com. I am home weekday mornings.');
    check('the dot the model dropped is kept', b.brain.getData().email, 'ramesh.iyer82@outlook.com');
    check('no spelling question after a spelled address', has(o.say, 'spell'), false);
  }

  console.log('\n🧪 A spelled email that arrives in two breaths is one email, and never a name');
  {
    const a = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'rattling noise')] }]);
    await a.brain.handle('My furnace is making a rattling noise.');
    await a.brain.handle('No, none of that.');
    await a.brain.handle('Maria Lopez.');
    await a.brain.handle('973-555-0127.');
    let o = await a.brain.handle('It is t v a n c a u w e n b e r g e.');
    check('Ava waits for the rest of the address', Boolean(o.wait), true);
    o = await a.brain.handle('at g mail dot com.');
    check('the two breaths make one email', a.brain.getData().email, 'tvancauwenberge@gmail.com');
    {
      const { shapeForSpeech } = require('./pipeline/speech-shaping');
      const c = brainWith([
        { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'rattling noise'), f('start_time', 'yesterday'), f('severity', 'still running')] },
        { fields: [f('street', '12 Laurel Avenue'), f('city', 'Madison'), f('state', 'NJ'), f('zip', '07940')] },
        { fields: [f('availability', 'weekdays after 3 PM')] },
      ]);
      await c.brain.handle('My furnace has been making a rattling noise since yesterday, it is still running.');
      await c.brain.handle('No, none of that.');
      await c.brain.handle('Maria Lopez.');
      await c.brain.handle('973-555-0127.');
      await c.brain.handle('T, V, A, N, C, A, U, W, E, N, B, E, R, G, E at gmail dot com.');
      await c.brain.handle('12 Laurel Avenue, Madison, New Jersey 07940.');
      const r = await c.brain.handle('Weekdays after 3 PM.');
      const spoken = shapeForSpeech(r.say);
      check('a spelled email is said aloud in the read-back', [has(spoken, 'email tvancauwenberge at gmail dot com'), has(spoken, 'as you spelled it')], [true, false]);
    }
    check('the last name is untouched', a.brain.getData().lastName, 'Lopez');
    check('Ava moves on without asking again', has(o.say, 'email') || has(o.say, 'spell'), false);

    const b = brainWith([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'rattling noise')] }]);
    await b.brain.handle('My furnace is making a rattling noise.');
    await b.brain.handle('No, none of that.');
    await b.brain.handle('Maria Lopez.');
    await b.brain.handle('973-555-0127.');
    await b.brain.handle('D, K, O, W, A, L, C, Z, Y, K.');
    await b.brain.handle('Gmail dot com.');
    check('the rest given without the word "at"', b.brain.getData().email, 'dkowalczyk@gmail.com');
  }

  console.log('\n🧪 No spelling loop: asked at most twice, never again once spelled');
  {
    const reads = [{ fields: [f('intent', 'hvac_service'), f('symptoms', 'rattling noise')] }]; // the bare name needs no model read
    for (let n = 0; n < 12; n++) reads.push({ fields: [], flags: ['unclear'] });
    const a = brainWith(reads);
    await a.brain.handle('My furnace is making a rattling noise.');
    await a.brain.handle('No, none of that.');
    let asks = 0;
    let o = await a.brain.handle('Marek Voychekovski.');
    if (has(o.say, 'spell')) asks++;
    for (const said of ['Double you oh jay see eye.', 'Whoa, jeh, see, eye, eh.', 'Like I said.', 'Hello?']) {
      if (!has(o.say, 'spell')) break;
      o = await a.brain.handle(said);
      if (has(o.say, 'spell')) asks++;
    }
    check('the spelling is asked for at most twice', asks, 2);
    check('then Ava moves on', has(o.say, 'spell'), false);

    const b = brainWith([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'rattling noise')] },
      { fields: [f('first_name', 'Marek'), f('last_name', 'Voychekovski')] },
      { fields: [f('last_name', 'Voychekovski')] },
      { fields: [f('email', 'marek@example.com'), f('last_name', 'Voychekovski')] },
    ]);
    await b.brain.handle('My furnace is making a rattling noise.');
    await b.brain.handle('No, none of that.');
    o = await b.brain.handle('Marek Voychekovski.');
    check('an uncommon name is asked about once', has(o.say, 'spell your last name'), true);
    o = await b.brain.handle('W, O, J, C, I, E, C, H, O, W, S, K, I.');
    check('the spelling is taken', b.brain.getData().lastName, 'Wojciechowski');
    check('and not asked for again', has(o.say, 'spell your last name') || has(o.say, 'spell that'), false);
    o = await b.brain.handle('973-555-0127. That is Marek Voychekovski.');
    check('saying the name again does not bring the question back', has(o.say, 'spell your last name') || has(o.say, 'spell that'), false);
    check('the spelled name is kept', b.brain.getData().lastName, 'Wojciechowski');
  }


  console.log('\n🧪 Tim\'s staging call of Dec 10 2026, as the transcriber heard it');
  {
    // The model reads are the ones logged for the call; the phone and email turns are read by patterns.
    const { brain } = brainWith([
      { fields: [f('intent', 'hvac_service')] },
      { fields: [f('system_type', 'boiler')], flags: ['unclear'] },
      { fields: [f('symptoms', 'not coming out at all')] },
      { fields: [f('start_time', 'two days ago')] },
      { fields: [f('severity', 'completely out')], flags: ['yes'] },
      { fields: [f('availability', 'Wednesdays after 2 PM')] },
      { fields: [f('first_name', 'Timothy'), f('last_name', 'Van Cauwenberge')] },
      { fields: [f('street', '171 Main Street'), f('unit', 'Apt 60'), f('city', 'Madison'), f('state', 'NJ')] },
      { fields: [f('zip', '07940')] },
      { fields: [f('availability', 'weekdays after 2 PM')] },
    ], '+19738852528', { safetyQuestion: false, contactFirst: false });
    let o = await brain.handle("I... yeah. I'm having some HVAC issues.");
    check('the first question is not bare', o.say, 'Sure, I can help with that. What type of system is it?');
    o = await brain.handle("I'm not exactly sure what... I I I think I have I have radiators and stuff, so whatever uses that.");
    check('unsure, but has radiators: reassured, told it is a boiler, then the symptoms', o.say, 'No problem. With radiators, that means you have a boiler. What symptoms are you noticing?');
    o = await brain.handle('No. He just coming out at all.');
    check('no acknowledgement two turns running', o.say, 'When did this start?');
    o = await brain.handle("I'd say two days ago.");
    check('a plain one after that', o.say, 'Okay. Is the system completely out, or still running?');
    o = await brain.handle("Give me the window heat. I would say that it's completely out.");
    check('and none again', o.say, 'What days and times usually work best for you?');
    o = await brain.handle('Uh, Wednesdays after two PM.');
    check('the availability is said back at once, where a mishearing can be caught', o.say, 'Wednesdays after 2 PM, got it. Can I get your first and last name?');
    o = await brain.handle('The first name is Timothy. the last name is Van Palmer, v a n c a u w e n b e r g e.');
    check('thanks for the name, then the number that came with the call is offered', o.say, "Thank you. Is the best phone number the one you're calling from, or a different one?");
    check('the spelled name is on file', brain.getData().lastName, 'Van Cauwenberge');
    o = await brain.handle("The one I'm calling from.");
    check('"the one I\'m calling from" saves the caller ID', [brain.getData().phone, o.say], ['973-885-2528', "Okay, I'll use this number. And what's the best email for updates?"]);
    o = await brain.handle('Uh, that would be ten ten Caldwell, t i m b a n c a u. at Gmail dot com.');
    check('the spelled email is taken the first time, and the letter that disagrees with the name is asked about', o.say, 'Thank you. One quick check on the email: is that V as in Victor, or B as in boy?');
    check('as heard, until the caller answers', brain.getData().email, 'timbancau@gmail.com');
    o = await brain.handle('V as in Victor.');
    check('the caller\'s letter is written in', [brain.getData().email, o.say], ['timvancau@gmail.com', "Thank you. What's the service address?"]);
    o = await brain.handle('One seven one Main Street, apartment sixty, Madison, New Jersey.');
    check('a question that starts with "And" gets no acknowledgement', o.say, 'And the zip code?');
    o = await brain.handle('Zero seven nine four zero.');
    const spoken = speech(o.say);
    check('the read-back spells the name and says the email aloud', [has(spoken, 'Timothy, last name spelled V, A, N, then C, A, U, W, E, N, B, E, R, G, E, phone 9 7 3, 8 8 5, 2 5 2 8, email tim van cau at gmail dot com.'), has(spoken, 'Cauwenberge'), has(spoken, 'as you spelled it')], [true, false, false]);
    o = await brain.handle('The availability should be weekdays after 2 PM, not Wednesdays.');
    check('a correction at the read-back still works', [brain.getData().availability, o.say], ['weekdays after 2 PM', 'Got it. Availability is weekdays after 2 PM. Is everything else correct?']);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'last night'), f('severity', 'completely out'), f('availability', 'any time')] }], '+19735550100');
    await brain.handle('My furnace went out last night, no heat at all, completely out. Any time works.');
    let o = await brain.handle('Dana Reed.');
    check('the caller ID question', has(o.say, "the one you're calling from, or a different one?"), true);
    o = await brain.handle('A different one.');
    check('"a different one" is asked for', [o.say, brain.getData()._phoneLocked], ["Sure. What's the best number to reach you?", false]);
    o = await brain.handle('973-555-0188.');
    check('and taken', [brain.getData().phone, has(o.say, 'email')], ['973-555-0188', true]);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'last night'), f('severity', 'completely out'), f('availability', 'any time')] }], '+19735550100');
    await brain.handle('My furnace went out last night, no heat at all, completely out. Any time works.');
    await brain.handle('Dana Reed.');
    let o = await brain.handle('Yeah.');
    check('a plain "yeah" to the caller ID question is an answer, not a thinking noise', [brain.getData().phone, has(o.say, "I'll use this number")], ['973-555-0100', true]);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'last night'), f('severity', 'completely out'), f('availability', 'any time')] }, { fields: [f('phone', '9735550144')], flags: ['no'] }], '+19735550100');
    await brain.handle('My furnace went out last night, no heat at all, completely out. Any time works.');
    await brain.handle('Dana Reed.');
    let o = await brain.handle("No, it's nine seven three five five five zero one four four.");
    check('a number said straight away is taken as before', [brain.getData().phone, has(o.say, 'email')], ['973-555-0144', true]);
  }
  {
    const { brain } = brainWith([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'last night'), f('severity', 'completely out'), f('availability', 'any time')] }], null, { safetyQuestion: false, contactFirst: false });
    await brain.handle('My furnace went out last night, no heat at all, completely out. Any time works.');
    const o = await brain.handle('Dana Reed.');
    check('no caller ID: the plain phone question', o.say, "Thank you. What's the best phone number to reach you?");
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')] }, { fields: [f('system_type', 'boiler')] }]);
    await brain.handle('My heat is acting up.');
    const o = await brain.handle('We have radiators.');
    check('radiators said with no doubt: Ava says what she took it to be', [o.say, brain.getData().details.systemType], ['Okay. With radiators, that means you have a boiler. What symptoms are you noticing?', 'boiler']);
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service')] }, { fields: [f('system_type', 'boiler')] }]);
    await brain.handle('My heat is acting up.');
    const o = await brain.handle("It's a boiler.");
    check('a system the caller names gets no explanation', o.say, 'What symptoms are you noticing?');
  }
  {
    const { brain } = liveBrain([{ fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat')] }]);
    const o = await brain.handle('My furnace died, there is no heat in the house.');
    check('sympathy for a breakdown, once', o.say, 'Sorry to hear that. When did this start?');
  }
  check('a sound-alike letter against the spelled name is found', emailLetterDoubt('timbancau@gmail.com', ['Van Cauwenberge', 'Timothy']), { at: 3, heard: 'b', name: 'v', len: 6 });
  check('an email that already holds the name is not doubted', emailLetterDoubt('tvancauwenberge@gmail.com', ['Van Cauwenberge', 'Tim']), null);
  check('an email with nothing of the name is not doubted', emailLetterDoubt('coolcat88@gmail.com', ['Van Cauwenberge', 'Tim']), null);
  check('a short name proves nothing', emailLetterDoubt('danbell@gmail.com', ['Pell', 'Dan']), null);
  check('the caller\'s letter is read', [pickLetter('v as in victor', 'v', 'b'), pickLetter("it's a b, like boy", 'v', 'b'), pickLetter('the first one', 'v', 'b'), pickLetter('yes', 'v', 'b'), pickLetter('it should be v', 'v', 'b')], ['v', 'b', 'v', null, 'v']);
  check('an email built from the name is said in pieces', [emailForSpeech('timvancau@gmail.com', ['Timothy', 'Van Cauwenberge']), emailForSpeech('maria.lopez@example.com', ['Maria', 'Lopez']), emailForSpeech('coolcat88@aol.com', ['Maria', 'Lopez'])], ['tim van cau at gmail dot com', 'maria dot lopez at example dot com', 'coolcat88 at aol dot com']);
  check('the word said before a spelled email is not part of it', spelledEmailIn('Uh, that would be ten ten Caldwell, t i m b a n c a u. at Gmail dot com.'), 'timbancau@gmail.com');

  console.log('\n🧪 Good-to-know questions: customer first, then fuel, brand and age, and owner or tenant last (each asked once)');
  const extrasBrain = (reads) => brainWith(reads, '+19735550100', { safetyQuestion: false, contactFirst: false, extras: true });
  const CUSTOMER_Q = 'Have you used RSE before, or do you have a maintenance plan with us?';
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'this morning'), f('severity', 'completely out')] },
      { fields: [], flags: ['yes'] },
      { fields: [f('fuel_type', 'oil')] },
      { fields: [f('brand', 'Weil-McLain'), f('system_age', 'about 15 years')] },
      { fields: [f('availability', 'weekday mornings')] },
      { fields: [f('email', 'maria@example.com')] },
      { fields: [f('street', '14 Elm Street'), f('city', 'Montclair'), f('state', 'NJ'), f('zip', '07042')] },
      { fields: [] },
    ]);
    let o = await brain.handle('My furnace went completely out this morning, there is no heat.');
    check('the first question after the problem: does RSE know them', o.say.endsWith(CUSTOMER_Q), true);
    o = await brain.handle('Yeah, you guys installed it.');
    check('then a furnace is asked what it burns', o.say.endsWith('Is it gas, oil, or propane?'), true);
    o = await brain.handle("It's oil.");
    check('then the brand and age, in one question', has(o.say, 'Do you know the brand, and roughly how old it is?'), true);
    o = await brain.handle("It's a Weil-McLain, about fifteen years old.");
    check('then availability', has(o.say, 'days and times'), true);
    o = await brain.handle('Weekday mornings.');
    o = await brain.handle('Maria Lopez.');
    o = await brain.handle("The one I'm calling from.");
    o = await brain.handle('maria at example dot com');
    check('then the address', has(o.say, 'service address'), true);
    o = await brain.handle('14 Elm Street, Montclair, New Jersey, 07042.');
    check('after the address: owner, tenant or manager', has(o.say, 'are you the owner there, a tenant, or a property manager?'), true);
    o = await brain.handle("I'm renting.");
    check('then the read-back, which does not repeat the extra answers', [o.recap, has(o.say, 'oil'), has(o.say, 'tenant')], [true, false, false]);
    const d = brain.getData();
    check('stored for the office', [d.details.fuelType, d.details.brandPreference, d.details.systemAge, d.details.customerStatus, d.details.callerRole], ['oil', 'Weil-McLain', 'about 15 years', 'existing', 'tenant']);
    check('and in the office summary', [has(d.situationSummary, 'Fuel oil, brand Weil-McLain.'), has(d.situationSummary, 'Caller: existing customer (to confirm), tenant.')], [true, true]);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service')] },
      { fields: [], flags: ['no'] },
    ]);
    let o = await brain.handle('Hi, I need some help with my heating.');
    check('asked before the system questions, even when nothing else is known yet', o.say.endsWith(CUSTOMER_Q), true);
    o = await brain.handle('No, first time.');
    check('a new customer, then the system', [brain.getData().details.customerStatus, has(o.say, 'type of system')], ['new', true]);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'heat pump'), f('symptoms', 'not heating'), f('start_time', 'yesterday'), f('severity', 'still running'), f('customer_status', 'new')] },
      { fields: [], flags: ['declined'] },
    ]);
    let o = await brain.handle("First time calling you. My heat pump is running but not heating since yesterday.");
    check('said up front: not asked; a heat pump is not asked about fuel', [has(o.say, 'Have you used RSE'), has(o.say, 'gas, oil'), has(o.say, 'Do you know the brand')], [false, false, true]);
    o = await brain.handle('No idea, sorry.');
    check('"no idea": the examples once, not the same question', [has(o.say, 'Do you know the brand'), has(o.say, 'Some common ones are'), has(o.say, 'Does one of those sound right')], [false, true, true]);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'boiler'), f('symptoms', 'loud banging'), f('start_time', 'last night'), f('severity', 'still running'), f('caller_role', 'tenant'), f('fuel_type', 'gas')] },
      { fields: [], reply: "It's so the team knows whether you're already on file." },
      { fields: [f('customer_status', 'plan member')] },
    ]);
    let o = await brain.handle("I'm a tenant, the gas boiler has been banging loudly since last night but it's still running.");
    o = await brain.handle('Why do you ask?');
    check('a question back is answered and the question asked once more', o.say.endsWith(CUSTOMER_Q), true);
    o = await brain.handle('We have the Home Comfort Plan.');
    check('fuel said up front is not asked for', [has(o.say, 'gas, oil'), has(o.say, 'Do you know the brand')], [false, true]);
    check('a plan member, and a tenant who said so is never asked', [brain.getData().details.customerStatus, brain.getData().details.callerRole], ['plan member', 'tenant']);
    check('the summary says the plan is to confirm', has(brain.getData().situationSummary, 'on a maintenance plan (to confirm), tenant'), true);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'generator'), f('generator_type', 'existing'), f('generator_issue', "won't start")] },
      { fields: [], flags: ['yes'] },
      { fields: [f('brand', 'Generac'), f('generator_size', '22 kilowatt')] },
    ]);
    let o = await brain.handle("My generator won't start.");
    check('a generator call: the customer question first', o.say.endsWith(CUSTOMER_Q), true);
    o = await brain.handle('Yes, you serviced it last year.');
    check('then brand and size', has(o.say, 'Do you know the brand and size of the generator?'), true);
    o = await brain.handle("It's a 22 kilowatt Generac.");
    const d = brain.getData();
    check('stored, then availability', [d.details.brandPreference, d.details.generatorSize, d.details.customerStatus, has(o.say, 'days and times')], ['Generac', '22 kilowatt', 'existing', true]);
    check('generator summary', has(d.situationSummary, 'Existing generator (Generac)') && has(d.situationSummary, 'Size 22 kilowatt.'), true);
  }
  {
    const { brain } = extrasBrain([{ fields: [f('intent', 'membership')] }, { fields: [f('fuel_type', 'oil'), f('caller_role', 'owner'), f('coverage_type', 'monthly')] }]);
    let o = await brain.handle("I'd like to ask about your maintenance plans.");
    check('a plan inquiry is only asked whether they have used RSE', o.say.endsWith('Have you used RSE before?'), true);
    o = await brain.handle('Hmm, monthly I guess.');
    check('answers the caller never gave are not stored', [brain.getData().details.fuelType, brain.getData().details.callerRole, brain.getData().details.customerStatus], [null, null, null]);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'heat pump'), f('symptoms', 'stopped working'), f('start_time', 'yesterday'), f('severity', 'completely out'), f('brand', 'Carrier'), f('street', '14 Elm Street'), f('city', 'Montclair'), f('zip', '07042'), f('availability', 'weekday mornings'), f('customer_status', 'new')] },
      { fields: [], flags: ['no_email'] },
      { fields: [], flags: ['wants_human'] },
    ]);
    let o = await brain.handle("My Carrier heat pump stopped working yesterday, it's completely out, I'm at 14 Elm Street in Montclair 07042, weekday mornings work, and I'm a new customer.");
    o = await brain.handle('Maria Lopez.');
    o = await brain.handle("The one I'm calling from.");
    o = await brain.handle('No email.');
    check('everything else given: only the owner question is left', has(o.say, 'are you the owner there'), true);
    o = await brain.handle('Owner.');
    check('"Owner." is an answer, not a request for the owner', [o.transfer || false, o.recap, brain.getData().details.callerRole], [false, true, 'owner']);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'heat pump'), f('symptoms', 'stopped working'), f('start_time', 'yesterday'), f('severity', 'completely out'), f('brand', 'Carrier'), f('street', '14 Elm Street'), f('city', 'Montclair'), f('zip', '07042'), f('availability', 'weekday mornings')] },
      { fields: [f('customer_status', 'existing')] },
      { fields: [], flags: ['no_email'] },
      { fields: [f('caller_role', 'tenant')] },
    ]);
    let o = await brain.handle("My Carrier heat pump stopped working yesterday, it's completely out, I'm at 14 Elm Street in Montclair 07042, weekday mornings work.");
    o = await brain.handle("Yes, we've used you before, and we do have a maintenance plan.");
    check('used RSE before AND has a plan: the plan is what the office sees', brain.getData().details.customerStatus, 'plan member');
    o = await brain.handle('Maria Lopez.');
    o = await brain.handle("The one I'm calling from.");
    o = await brain.handle('No email.');
    o = await brain.handle("I'm not the owner, my mother is the owner.");
    const d = brain.getData();
    check('"not the owner, my mother is": no role guessed, the words go to the office', [d.details.callerRole, d.notes.some((n) => n.includes('my mother is the owner')), o.recap], [null, true, true]);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'this morning'), f('severity', 'completely out')] },
      { fields: [], flags: ['no'] },
      { fields: [f('fuel_type', 'gas')], flags: ['yes'] },
    ]);
    let o = await brain.handle('My furnace went completely out this morning, there is no heat.');
    o = await brain.handle('No.');
    o = await brain.handle('Uh huh.');
    check('"Uh huh" to the fuel question stores no fuel, and the question is not pressed', [brain.getData().details.fuelType, has(o.say, 'gas, oil'), has(o.say, 'Do you know the brand')], [null, false, true]);
  }

  console.log("\n🧪 Tim's staging call of Dec 11 2026 (call 2834): questions back are answered, Ava says \"I\"");
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'boiler'), f('symptoms', 'no heat'), f('start_time', 'Tuesday morning'), f('customer_status', 'new')] },
      { fields: [f('note', 'caller asked what boilers typically run on')], reply: '' },
      { fields: [], flags: ['declined'] },
      { fields: [], reply: "I'm sorry. Ava can't give brand examples. But if you know the name on your boiler, just tell me." },
      { fields: [f('system_age', 'about six years')] },
    ]);
    let o = await brain.handle("I've never used you before. My boiler has had no heat since Tuesday morning.");
    check('a boiler is asked what it burns', o.say.endsWith('Is it gas, oil, or propane?'), true);
    o = await brain.handle("Are boilers usually one type? Because I'm not too sure.");
    check('"Are boilers usually one type?" is answered, then asked once more', [has(o.say, 'Most boilers around here run on natural gas or oil'), o.say.endsWith('Is it gas, oil, or propane?')], [true, true]);
    o = await brain.handle("I really don't know.");
    check('still not sure: on to the brand, not the same question', [has(o.say, 'gas, oil'), has(o.say, 'Do you know the brand')], [false, true]);
    o = await brain.handle('Can you give me some popular brand examples?');
    check('asked for brand examples, Ava gives them', [has(o.say, 'Some common ones are Weil-McLain, Burnham and Peerless.'), has(o.say, 'Ava'), o.say.endsWith('Does one of those sound right? And roughly how old is it?')], [true, false, true]);
    o = await brain.handle("I don't know the brand, but it's probably about six years old.");
    check('then availability', [has(o.say, 'days and times'), brain.getData().details.systemAge], [true, 'about six years']);
  }
  console.log('\n🧪 Staging calls 2836 and 2837 (Dec 11 2026): baseboards misheard, brand examples with the age given, "Propane" misheard');
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat'), f('severity', "it's bad")] },
      { fields: [f('customer_status', 'new')], flags: ['no'] },
      { fields: [], flags: ['declined'] },
      { fields: [f('system_type', 'baseboard')], flags: ['yes'] },
      { fields: [f('start_time', 'about two days ago')] },
      { fields: [f('fuel_type', 'propane')] },
      { fields: [f('system_age', '6 years')], flags: ['declined'] },
      { fields: [], flags: ['no'] },
    ]);
    let o = await brain.handle("Oh, yeah. I'm having some issues. I got no heat right now. It's bad.");
    o = await brain.handle('No.');
    o = await brain.handle("I'm not too sure.");
    check('not sure of the system: the helping question', has(o.say, 'radiators or baseboards'), true);
    o = await brain.handle('Uh, Yeah. I got base sports.');
    check('"baseboards" misheard as "base sports": still a boiler, and Ava says so', [brain.getData().details.systemType, has(o.say, 'that means you have a boiler')], ['boiler', true]);
    o = await brain.handle("I'd say about two days ago.");
    check('a boiler is asked what it burns', o.say.endsWith('Is it gas, oil, or propane?'), true);
    o = await brain.handle('Pro pain.');
    check('"Propane" misheard: the answer is kept', [brain.getData().details.fuelType, has(o.say, 'Do you know the brand')], ['propane', true]);
    o = await brain.handle("I'm not too sure what the brand could be, but it was six years old.");
    check('wondering what the brand could be gets the examples, and the age is kept', [has(o.say, 'Some common ones are Weil-McLain, Burnham and Peerless.'), o.say.endsWith('Does one of those sound right?'), brain.getData().details.systemAge], [true, true, '6 years']);
    o = await brain.handle('No, none of those.');
    check('asked once: then availability', has(o.say, 'days and times'), true);
  }
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'furnace'), f('symptoms', 'no heat'), f('start_time', 'this morning'), f('severity', 'completely out'), f('customer_status', 'new')] },
      { fields: [f('fuel_type', 'gas')] },
      { fields: [], flags: ['declined'] },
    ]);
    let o = await brain.handle('First time calling. My furnace went completely out this morning, there is no heat.');
    o = await brain.handle('Gas.');
    o = await brain.handle("I don't know the brand or how old it is.");
    check('a plain "I don\'t know" gets the examples too', [has(o.say, 'Some common ones are Carrier'), o.say.endsWith('Does one of those sound right? And roughly how old is it?')], [true, true]);
  }
  console.log('\n🧪 The customer question: the answer is acknowledged, since nothing is looked up yet');
  for (const [said, read, status, line] of [
    ["I'm not sure.", { fields: [], flags: ['declined'] }, 'unsure', 'A team member can confirm that when they get back to you.'],
    ['Yes, you guys installed it.', { fields: [f('customer_status', 'existing')], flags: ['yes'] }, 'existing', 'Okay, noted for when a team member gets back to you.'],
    ['Yeah, I have the maintenance plan.', { fields: [f('customer_status', 'plan member')], flags: ['yes'] }, 'plan member', 'Okay, noted for when a team member gets back to you.'],
    ['No.', { fields: [f('customer_status', 'new')], flags: ['no'] }, 'new', ''],
  ]) {
    const { brain } = extrasBrain([{ fields: [f('intent', 'hvac_service'), f('symptoms', 'no heat')] }, read]);
    let o = await brain.handle('My heat is not working.');
    o = await brain.handle(said);
    check(`"${said}"`, [brain.getData().details.customerStatus, line ? has(o.say, line) : !has(o.say, 'team member'), o.say.endsWith('What type of system is it?')], [status, true, true]);
  }
  console.log('\n🧪 Tim\'s call of Dec 11 2026, 5:09 PM: the brand unknown with the age given, and "what number is that?"');
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'boiler'), f('symptoms', 'no heat'), f('start_time', 'yesterday'), f('severity', 'completely out'), f('customer_status', 'new')] },
      { fields: [f('fuel_type', 'oil')] },
      { fields: [f('system_age', '6 to 8 years')], flags: ['declined'] },
      { fields: [], flags: ['no'] },
      { fields: [f('availability', 'Tuesdays at 10')] },
      { fields: [f('first_name', 'Tim'), f('last_name', 'Smith')] },
      { fields: [], flags: ['unclear'] },
      { fields: [], flags: ['yes'] },
    ]);
    let o = await brain.handle('First time calling. My boiler went completely out yesterday, there is no heat.');
    o = await brain.handle('Oil.');
    o = await brain.handle("I don't know what brand, but for the age, I think it's 6 to 8 years old.");
    check('brand unknown, age given: the examples come without asking', [has(o.say, 'Some common ones are Weil-McLain, Burnham and Peerless.'), o.say.endsWith('Does one of those sound right?'), brain.getData().details.systemAge], [true, true, '6 to 8 years']);
    o = await brain.handle('No.');
    check('then availability', has(o.say, 'days and times'), true);
    o = await brain.handle('Tuesdays at 10.');
    o = await brain.handle('Tim Smith.');
    check('the phone question', has(o.say, "the one you're calling from"), true);
    o = await brain.handle('What number is that? Can you read it to me?');
    check('asked which number: Ava reads it', o.say, "You're calling from 973-555-0100. Is that the best number, or is there a different one?");
    o = await brain.handle('Yes.');
    check('a yes takes it', [brain.getData().phone, has(o.say, 'email')], ['973-555-0100', true]);
  }
  console.log('\n🧪 Curveballs (Dec 11 2026): off-script lines at a question are dealt with, not repeated past');
  {
    const { brain } = extrasBrain([
      { fields: [f('intent', 'hvac_service'), f('system_type', 'boiler'), f('symptoms', 'no heat'), f('start_time', 'yesterday'), f('severity', 'completely out'), f('customer_status', 'new')] },
      { fields: [], flags: ['asks_repeat'] },
      { fields: [] },
      { fields: [], flags: ['declined'] },
      { fields: [] },
      { fields: [], flags: ['unclear'] },
      { fields: [] },
      { fields: [f('availability', 'weekday mornings')] },
      { fields: [f('first_name', 'Dana'), f('last_name', 'Miller')] },
      { fields: [] },
      { fields: [] },
    ]);
    let o = await brain.handle('First time calling. My boiler went completely out yesterday, there is no heat.');
    o = await brain.handle('I do not follow, what do you mean by that?');
    check('"what do you mean?" at the fuel question is explained', [has(o.say, 'Most boilers'), o.say.endsWith('Is it gas, oil, or propane?')], [true, true]);
    o = await brain.handle('Can we skip that one?');
    check('"can we skip that one?" moves on', o.say, 'No problem. Do you know the brand, and roughly how old it is?');
    o = await brain.handle("I don't know.");
    o = await brain.handle('Maybe the second one.');
    check('"the second one" picks from the brand list', [brain.getData().details.brandPreference, o.say.startsWith('Burnham, got it.')], ['Burnham', true]);
    o = await brain.handle('What do you mean?');
    check('"what do you mean?" at availability gets an example', [has(o.say, 'For example, weekday mornings'), has(o.say, 'days and times')], [true, true]);
    o = await brain.handle('I already told you that.');
    check('"I already told you that" gets an apology, then the question', o.say, 'Sorry about that, I must have missed it. What days and times usually work best for you?');
    o = await brain.handle('Weekday mornings.');
    o = await brain.handle('Dana Miller.');
    o = await brain.handle('Can we skip that one?');
    check('the phone number cannot be skipped', o.say.startsWith('I do need that one so the team can reach you.'), true);
  }
  check('Ava never names herself in a reply', [
    firstPerson("I'm sorry. Ava can't give brand examples."), firstPerson("Ava doesn't have that information, but the team can confirm it."),
    firstPerson('Sorry, Ava only takes details for the office.'), firstPerson("That's something Ava cannot do."), firstPerson("I'm Ava, an AI assistant for RSE Energy."),
  ], ["I'm sorry. I can't give brand examples.", "I don't have that information, but the team can confirm it.", 'Sorry, I only take details for the office.', "That's something I cannot do.", "I'm Ava, an AI assistant for RSE Energy."]);
  check('brand examples fit the equipment', [has(brandHelp('generator'), 'Generac'), has(brandHelp('mini split'), 'Mitsubishi'), has(brandHelp('furnace'), 'Carrier'), has(fuelHelp('furnace'), 'Most furnaces')], [true, true, true, true]);

  console.log(failures ? `\n❌ ${failures} check(s) failed` : '\n✅ All relay-brain checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
