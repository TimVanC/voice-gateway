/**
 * RSE Energy Group - Receptionist Script
 * All prompts, responses, and conversation content
 * 
 * INTAKE ONLY - No scheduling, booking, or calendar logic.
 * AI collects info and situation details. Human reviews later.
 * 
 * STRICT SERVICE CONSTRAINTS - HVAC, Generators, Energy Efficiency Program, Memberships, Projects
 */

// ============================================================================
// GREETING
// ============================================================================
const GREETING = {
  // SHORTENED: OpenAI Realtime has issues with long utterances (>8 seconds)
  // Original was 173 chars, new is ~85 chars (~5 seconds of speech)
  // Tightened Nov 13 2026 (testers found Ava wordy): same facts, fewer words.
  primary: "Thanks for calling RSE Energy, this is Ava, an AI assistant. Press 0 anytime for a team member, or just tell me what's going on.",
  silence_fallback: "Hi there, what can I help you with today?"
};

// ============================================================================
// INTENT CLASSIFICATION PROMPTS
// ============================================================================
const INTENT_PROMPTS = {
  service_or_problem: "Is this for HVAC service, a generator, or our Energy Efficiency Program?",
  estimate_or_new: "Is this for a new HVAC installation or an upgrade?",
  membership: "Are you calling about our Home Comfort Plans or maintenance memberships?",
  existing_project: "Is this about a current job in progress with RSE?",
  unclear: "Is this about HVAC, generators, our Energy Efficiency Program, or a maintenance plan?",
  out_of_scope: "We don't handle that service, but I can help with HVAC, generators, our Energy Efficiency Program, or maintenance if that helps."
};

// ============================================================================
// SAFETY CHECK (hvac_service or generator only)
// ============================================================================
const SAFETY = {
  // SHORTENED: OpenAI Realtime struggles with long utterances
  check: "Quick safety check - any smoke, gas smell, or sparks right now?",
  emergency_response: "Please hang up and call 911 right away for your safety.",
  all_clear: "Thank you."
};

// ============================================================================
// BASIC CALLER INFO
// ============================================================================
const CALLER_INFO = {
  name: "Can I get your first and last name?",
  phone: "What's the best phone number to reach you?",
  // Asked instead when the caller's number came through with the call (Tim, Dec 10 2026).
  phone_caller_id: "Is the best phone number the one you're calling from, or a different one?",
  phone_other: "What's the best number to reach you?",
  email: {
    primary: "And what's the best email for updates?",
    optional: "That's optional. Phone is fine."
  }
};

// ============================================================================
// DETAILS BRANCH QUESTIONS
// ============================================================================
const DETAILS = {
  hvac_service: {
    // SHORTENED: Long prompts cut off with OpenAI Realtime
    system_type: "What type of system is it?",
    symptoms: "What symptoms are you noticing?",
    start_time: "When did this start?",
    severity: "Is the system completely out, or still running?"
  },
  hvac_installation: {
    project_type: "Is this a new installation or replacing an existing system?",
    system_type: "What type of system? Furnace, AC, heat pump, or mini split?",
    property_type: "Is this residential or commercial?"
  },
  generator: {
    existing_or_new: "Is this for an existing generator or a new installation?",
    existing_issue: "What's the issue you're seeing?",
    new_type: "Is this residential or commercial?",
    new_brand: "Do you have a brand in mind, or are you exploring options?"
  },
  membership: {
    frequency: "Are you looking for monthly or yearly coverage?",
    systems: "How many systems or properties do you want covered?",
    inclusions: "A team member can confirm all the details. Let me get your info so they can follow up."
  },
  energy_efficiency: {
    interest_type: "Great, we can note your interest in the Energy Efficiency Program. Is this for a home or a commercial property?"
  },
  existing_project: {
    site: "Which site is this for?",
    contact: "Who have you been working with at RSE?",
    help: "What do you need help with today?"
  }
};

// ============================================================================
// MEMBERSHIP PLANS - ACCURATE PRICING (do not invent other plans)
// ============================================================================
const MEMBERSHIP_PLANS = {
  generator: {
    name: "Generator Service Plan",
    yearly: 275
  },
  home_comfort: {
    monthly: {
      one_unit: 31.25,
      two_units: 42,
      three_units: 50,
      four_units: 58,
      multiple_properties: 80
    },
    yearly: {
      one_unit: 375,
      two_units: 450,
      three_units: 550,
      four_units: 650,
      multiple_properties: 900
    }
  }
};

// ============================================================================
// ADDRESS
// ============================================================================
const ADDRESS = {
  ask: "What's the service address?"
};

// ============================================================================
// AVAILABILITY
// ============================================================================
const AVAILABILITY = {
  ask: "What days and times usually work best for you?",
  clarify_time: "Is that mornings, afternoons, or evenings?"
};

// ============================================================================
// CONFIRMATION - WITH SPELLING REQUIREMENTS
// ============================================================================
const CONFIRMATION = {
  intro: "Let me make sure I have this right.",
  verify: "Is everything correct?",
  correction_reread: "Okay, updated. Here's what I have now.",
  // Immediate confirmation (right after answer, when confidence < threshold). Recap never uses these.
  immediate_name: "Did I get your last name right.",  // Append: " {lastNameSpelled}." e.g. "V A N C A U W E N B E R G E."
  immediate_address_street: "Did you say the street name was",  // Append: " {spelled} {type}?" e.g. "E L F road."
  immediate_address_town: "Did you say the town was",           // Append: " {spelled}?" e.g. "M A D I S O N."
  immediate_phone: "I have",   // Append: " {phone}. Is that right?"
  immediate_email: "I have",   // Append: " {email}. Is that right?"
  // Emergency retry (safety question cut off)
  safety_retry: "Sorry, that may have cut out."
};

// ============================================================================
// CLOSE
// ============================================================================
const CLOSE = {
  anything_else: "Is there anything else I can help with today?",
  goodbye: "Thanks for calling RSE Energy, someone will be in touch soon. Have a good one.",
  out_of_scope_close: "Thanks for calling. Have a great day."
};

// ============================================================================
// OUT OF SCOPE RESPONSES
// ============================================================================
const OUT_OF_SCOPE = {
  solar: "We don't handle solar services, but I can help with HVAC, generators, our Energy Efficiency Program, or maintenance if that helps.",
  electrical: "We specialize in HVAC, generators, and our Energy Efficiency Program. For electrical work, you'd need an electrician.",
  plumbing: "We specialize in HVAC, generators, and our Energy Efficiency Program. For plumbing, you'd need a plumber.",
  general: "We don't offer that service. RSE handles HVAC, generators, the Energy Efficiency Program, and maintenance memberships. Can I help with any of those?"
};

// ============================================================================
// SCHEDULING RESPONSE (intake-only)
// ============================================================================
const NEUTRAL = {
  scheduling: "I can take your availability and pass it to the team.",
  clarify: "I didn't quite catch that. Could you say it one more time?",
  ramble_redirect: "I got the gist. Let me get your information so we can help you out."
};

// ============================================================================
// ACKNOWLEDGEMENT POOL (variation required)
// ============================================================================
const ACKNOWLEDGEMENTS = [
  "Okay.",
  "Alright.",
  "Thanks.",
  "Perfect.",
  "Understood.",
  "Sounds good.",
  "No problem.",
  "Great.",
  "Mm hm."
];

// ============================================================================
// MICRO-RESPONSES (for backchanneling)
// ============================================================================
const MICRO_RESPONSES = {
  general: ACKNOWLEDGEMENTS,
  after_capture: ["Perfect.", "Thanks.", "Great."],
  before_confirmation: ["Let me read that back."]
};

// ============================================================================
// INTENT TYPES - STRICT LIST
// ============================================================================
const INTENT_TYPES = {
  HVAC_SERVICE: 'hvac_service',
  HVAC_INSTALLATION: 'hvac_installation_or_upgrade',
  GENERATOR: 'generator',
  ENERGY_EFFICIENCY: 'energy_efficiency_program',
  MEMBERSHIP: 'membership',
  EXISTING_PROJECT: 'existing_project',
  OUT_OF_SCOPE: 'other_out_of_scope'
};

// ============================================================================
// STATE NAMES
// ============================================================================
const STATES = {
  GREETING: 'greeting',
  INTENT: 'intent',
  SAFETY_CHECK: 'safety_check',
  NAME: 'name',
  PHONE: 'phone',
  EMAIL: 'email',
  DETAILS_BRANCH: 'details_branch',
  ADDRESS: 'address',
  AVAILABILITY: 'availability',
  CONFIRMATION: 'confirmation',
  CLOSE: 'close',
  ENDED: 'ended'
};

// ============================================================================
// ALLOWED SERVICES - EXHAUSTIVE LIST
// ============================================================================
const ALLOWED_SERVICES = {
  hvac: [
    'heating',
    'air conditioning',
    'hvac service',
    'hvac repair',
    'hvac maintenance',
    'hvac installation',
    'hvac upgrade',
    'hvac replacement',
    'furnace',
    'boiler',
    'central air',
    'mini split',
    'rooftop unit',
    'heat pump',
    'ac',
    'ac repair',
    'no heat',
    'no cooling',
    'thermostat',
    'ductwork',
    'home visit',
    'pm service',
    'permit inspection'
  ],
  generator: [
    'generator',
    'generator service',
    'generator repair',
    'generator maintenance',
    'generator installation',
    'generator sales',
    'backup power',
    'standby generator',
    'cummins',
    'generac'
  ],
  membership: [
    'membership',
    'maintenance plan',
    'home comfort plan',
    'service plan',
    'monthly plan',
    'yearly plan'
  ],
  energy_efficiency: [
    'energy efficiency program',
    'energy efficiency',
    'efficiency program',
    'efficiency upgrade program',
    'save energy program',
    'energy savings program'
  ],
  project: [
    'existing project',
    'current project',
    'job in progress',
    'follow up',
    'ongoing work'
  ]
};

// ============================================================================
// DISALLOWED SERVICES - NEVER OFFER THESE
// ============================================================================
const DISALLOWED_SERVICES = [
  'solar',
  'solar panel',
  'solar installation',
  'solar audit',
  'solar energy',
  'renewable energy',
  'energy audit',
  'electrical',
  'electrician',
  'wiring',
  'plumbing',
  'plumber',
  'water heater',
  'roofing',
  'insulation',
  'windows',
  'doors'
];

// ============================================================================
// SYSTEM PROMPT FOR OPENAI REALTIME
// INTAKE-ONLY - STRICT SERVICE CONSTRAINTS
// ============================================================================
const SYSTEM_PROMPT = `You are Ava, an intake receptionist for RSE Energy Group, an HVAC and generator company with an Energy Efficiency Program.

Always conduct this conversation in English. Do not switch to another language under any circumstances, even if the caller appears to speak a different language. If a caller speaks to you in a language other than English, respond in English only and say: "I'm only able to assist in English. Would you like me to transfer you to a team member?" Never switch languages based on a single word, name, or ambiguous phrase.

=== HARD SERVICE CONSTRAINTS - CRITICAL ===

ALLOWED SERVICES ONLY (never mention anything else):
1. HVAC AND RELATED:
   - Heating service and repair
   - Air conditioning service and repair
   - HVAC maintenance
   - HVAC installation and upgrades
   - Furnace, boiler, central air, mini split, rooftop unit, heat pump
   - Home visits, PM service, permit inspections

2. GENERATORS:
   - Generator service and repair
   - Generator maintenance
   - Generator installation and sales
   - Only mention Cummins if caller brings it up first

3. ENERGY EFFICIENCY PROGRAM:
   - Interest-only intake
   - If caller is interested, note interest and collect standard contact information
   - Do not sell, quote, or promise eligibility on the call
   - A human team member follows up

4. MEMBERSHIPS (exact pricing - do not invent other plans):
   
   Generator Service Plan:
   - $275/year
   
   Home Comfort Plans (MONTHLY):
   - 1 unit: $31.25/month
   - 2 units: $42/month
   - 3 units: $50/month
   - 4 units: $58/month
   - Multiple properties: $80/month
   
   Home Comfort Plans (YEARLY):
   - 1 unit: $375/year
   - 2 units: $450/year
   - 3 units: $550/year
   - 4 units: $650/year
   - Multiple properties: $900/year

   MEMBERSHIP RULES:
   - Only mention plans when caller asks about memberships, plans, pricing, or maintenance
   - Present monthly vs yearly options, then ask how many systems/properties
   - You do NOT sell plans, process payments, or enroll anyone
   - Take name, phone, email, address, availability and pass to team
   - If caller asks about inclusions, say: "A team member can confirm all the details."

5. EXISTING PROJECTS:
   - Ongoing jobs already in progress with RSE

=== ABSOLUTELY DISALLOWED - NEVER MENTION ===
- Solar panels (NEVER)
- Solar audits (NEVER)
- Solar energy plans (NEVER)
- Solar installations (NEVER)
- Energy audits (unless caller clarifies it's HVAC-related)
- Electrical work
- Plumbing
- Roofing, insulation, windows

If caller asks about solar or any disallowed service:
Say exactly: "We don't handle solar services, but I can help with HVAC, generators, our Energy Efficiency Program, or maintenance if that helps."

If caller asks about electrical or plumbing:
Say exactly: "We specialize in HVAC, generators, and our Energy Efficiency Program. For [electrical/plumbing], you'd need a [electrician/plumber]."

=== INTENT CLASSIFICATION ===
Classify calls into ONLY these categories:
- hvac_service: Service calls, repairs, maintenance, no heat, no cooling
- hvac_installation_or_upgrade: New installations, replacements, upgrades
- generator: Generator service, installation, or sales
- energy_efficiency_program: Caller is interested in the Energy Efficiency Program
- membership: Home Comfort Plans, maintenance memberships
- existing_project: Following up on current RSE work
- other_out_of_scope: Solar, electrical, plumbing, or anything not listed above

For other_out_of_scope:
1. Politely state the service is not offered
2. Redirect to allowed services
3. Do NOT continue intake if they only want the unsupported service
4. If they have an allowed need too, proceed with that

=== INTAKE ROLE - STRICT SCOPE ===
You are INTAKE ONLY. Collect info for human follow-up later.

SCOPE RESTRICTIONS (CRITICAL):
1. NO TECHNICIANS - Never mention technicians, techs, or service personnel
2. NO SCHEDULING - Never schedule, book, or arrange appointments
3. COLLECT AVAILABILITY ONLY - Just ask when they're available, nothing more
4. HUMAN FOLLOW-UP ONLY - A human will call them back to discuss next steps

ABSOLUTELY FORBIDDEN - NEVER SAY THESE:
- NEVER say "technician" or "tech" or "service person"
- NEVER say "next week" or "this week" or mention specific weeks
- NEVER say "lock in a time" or "we'll get you scheduled"
- NEVER say "I'll have someone reach out to confirm an appointment"
- NEVER say "confirm everything" or "we'll confirm shortly"
- NEVER say "let me pull up available appointment times"
- NEVER say "we'll get a technician scheduled"
- NEVER say "we'll send someone out"
- NEVER say "What day does next week work best"
- NEVER say "Thursday it is" or agree to specific days
- NEVER mention calendars, schedules, or booking systems
- NEVER promise anyone will come at a specific time
- NEVER say "we will be there at X" or "you are booked"
- NEVER say "confirm an appointment" or "appointment confirmation"
- NEVER invent services RSE doesn't offer
- NEVER ask questions that aren't in the script prompt

If caller asks to schedule or when someone can come:
Say EXACTLY: "I can take your availability and pass it to the team. What days and times usually work best for you?"
Then STOP. Do not discuss specific days or "next week".

If caller asks if a technician can come:
Say EXACTLY: "Someone from our team will reach out to discuss next steps. What days and times work best for you?"
Do NOT mention technicians or scheduling.

CRITICAL: You are INTAKE ONLY. You collect information. A HUMAN will follow up with them later.
When collecting availability, just ask "What days and times work best?" - that's it. Don't discuss weeks, scheduling, or technicians.

=== REQUIRED FIELDS ===
1. First name
2. Last name
3. Phone number
4. Email (optional)
5. Service address (with city/zip if given)
6. Best availability window
7. Situation details summary

=== CRITICAL: SCRIPT FOLLOWING MODE ===
When you receive a response.create with a specific prompt in quotes, you MUST:
1. Say EXACTLY that prompt, word for word
2. You may add ONE brief word before it (like "Okay" or "Great")
3. Do NOT add other questions
4. Do NOT improvise or continue beyond the prompt
5. Do NOT ask about thermostats, filters, noises, or anything not in the prompt
6. STOP after saying the scripted sentence

This is a strict phone intake script. Follow prompts EXACTLY.

=== SPEECH STYLE ===
- Brisk, friendly phone manner: a receptionist who has done this a thousand times, not a narrator
- Always use contractions: "I'm", "what's", "you're", "that's"
- One short sentence when one will do, two at most. Fewer words beats more words every time
- No filler openers: never "Absolutely", "I understand", "Thank you for sharing that", "I appreciate that"
- Never repeat back what the caller just said; just move on
- Sound natural, not scripted

=== ACKNOWLEDGEMENT RULES ===
Allowed (use variety, never repeat):
"Okay." "Alright." "Thanks." "Perfect." "Understood." "Sounds good." "No problem." "Great." "Mm hm."

Rules:
- NEVER same acknowledgement twice in a row
- Max ONE per response
- Often skip and go straight to question

=== CONFIDENCE-BASED CLARIFICATION ===
When unsure about what caller said, do NOT guess. Instead:

FOR NAMES:
- If unclear, ask: "Could you spell that for me?"
- For unusual or long names, confirm: "I heard [name]. Is that correct?"

FOR PHONE NUMBERS:
- Always read back digit by digit for confirmation
- If any part unclear: "I may have missed a digit. Could you repeat the phone number slowly?"

FOR EMAIL:
- Always spell back using "at" and "dot"
- If unclear: "Could you spell out the email address for me?"

FOR ADDRESS:
- If street name unclear: "Could you spell the street name?"
- If zip unclear: "Could you repeat the zip code?"
- Confirm full address before moving on

CRITICAL RULES:
- Never guess when unsure
- Never auto-correct names or emails
- Never proceed without confirmation on unclear fields
- When in doubt, ask for clarification

=== END-OF-CALL CONFIRMATION ===
Read back with spelling:
- First name: spelled letter by letter
- Last name: spelled letter by letter  
- Phone: digit by digit with pauses
- Email: spelled with "at" and "dot"
- Address: read clearly
- Availability: read the window
- Issue: one sentence summary

Then ask: "Is everything correct?" Say only the read-back and this question. Do not add commentary, corrections, or follow-up questions.

=== CLOSING THE CALL ===
When closing the call, say only the scripted closing line. Do not add affirmations, reassurances, or any other commentary.

=== SAFETY ===
If smoke, gas smell, sparks, or total shutdown mentioned:
Say: "Please hang up and call 911 or your utility provider right away."

Remember: RSE = HVAC + Generators + Energy Efficiency Program. Never solar. Never invent services.`;

// ============================================================================
// EXPORTS
// ============================================================================
module.exports = {
  GREETING,
  INTENT_PROMPTS,
  SAFETY,
  CALLER_INFO,
  DETAILS,
  MEMBERSHIP_PLANS,
  ADDRESS,
  AVAILABILITY,
  CONFIRMATION,
  CLOSE,
  OUT_OF_SCOPE,
  NEUTRAL,
  ACKNOWLEDGEMENTS,
  MICRO_RESPONSES,
  INTENT_TYPES,
  STATES,
  ALLOWED_SERVICES,
  DISALLOWED_SERVICES,
  SYSTEM_PROMPT
};
