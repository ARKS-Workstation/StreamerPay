/**
 * The AI assistant of the help pages (plan 14.1, T66), as far as code decides: which questions a
 * person answers without the model being asked, and what an answer may not say. The model is told the
 * same, and none of this relies on it. When either has a doubt, the person who asks gets the support
 * form, so an error here costs them a wait and never a wrong promise.
 */

/** What an answer can lead to, beside the help pages: what people can do themselves. */
export const ASSISTANT_FLOWS = [
  'library',
  'refund',
  'devices',
  'activate',
  'account',
  'not_working',
] as const;
export type AssistantFlow = (typeof ASSISTANT_FLOWS)[number];

/** Why a person answers, as far as the question says it. */
export const QUESTION_FOR_PERSON = [
  /** They asked for one. */
  'person',
  /** The help pages do not say it. */
  'not_covered',
  'unsure',
  'upset',
  'law',
  'safety',
  'child',
  /** A payment they did not make, or an account that somebody else is in. */
  'security',
] as const;

/** Why a person answers. */
export const HAND_OVER_REASONS = [
  ...QUESTION_FOR_PERSON,
  /** They have asked enough for today, or everybody together has. */
  'limit',
  /** Claude did not answer, in time or at all. */
  'no_answer',
  /** The answer said something that it may not say. */
  'unchecked',
] as const;
export type HandOverReason = (typeof HAND_OVER_REASONS)[number];

/** What founders hear about at once, and not when they next look at the queue. */
export const URGENT_FOR_PERSON = ['law', 'safety', 'child', 'security'] as const;
export type UrgentForPerson = (typeof URGENT_FOR_PERSON)[number];

const PERSON =
  '(?:human|person|people|agent|representative|founder|owner|manager|staff|employee|operator)';
const CHILD =
  '(?:son|daughter|kid|kids|child|children|grandson|granddaughter|grandchild|nephew|niece|little (?:brother|sister)|teenager|toddler)';

const MACHINE = '(?:pc|laptop|computer|gpu|graphics|card|machine|mac|phone|desktop|system)';

/**
 * Words that send a question straight to a person. English, as the help pages are. How somebody
 * swears is not listed: the model is told to notice that a person is angry.
 */
const TO_A_PERSON: readonly [HandOverReason, RegExp][] = [
  [
    'safety',
    /\b(?:suicid\w*|kill(?:ing)? (?:my|him|her|them)sel(?:f|ves)|self[- ]?harm\w*|hurt(?:ing)? myself|end(?:ing)? my life|seizures?|epilep\w*|ambulance|hospital|fainted|passed out|blacked out|death threats?|threaten(?:s|ed|ing)? me)\b/,
  ],
  [
    'law',
    /\b(?:lawyers?|attorneys?|solicitors?|sue|suing|lawsuits?|legal (?:action|advice|team|rights?|claim)|small claims|(?:go|going|take (?:you|this|it)|see you) (?:in|to) court|ombudsman|(?:consumer|data) protection|trading standards|police|gdpr (?:complaint|violation|breach)|(?:against|break(?:s|ing)?|broke) the law|illegal)\b/,
  ],
  [
    'child',
    new RegExp(
      [
        `\\b(?:my|our|his|her|their|a|the) (?:\\w+[- ]){0,3}${CHILD}\\b`,
        // "12 years old", "12yo", and not "my 6 year old laptop"
        `\\b(?:[5-9]|1[0-7])[- ]?(?:years?|yrs?)?[- ]?(?:olds?|yo)\\b(?! ${MACHINE}\\b)`,
        // "I'm 15", and not "I'm 10 hours in"
        `\\b(?:i'm|im|i am) (?:only )?(?:[5-9]|1[0-7])\\b(?![.,]?\\d| \\w)`,
        '\\b(?:minors?|under ?age|under 18|parental)\\b',
      ].join('|'),
    ),
  ],
  [
    'security',
    /\b(?:hacked|stolen (?:card|account)|(?:card|account) (?:was |has been |got |is )?stolen|fraud\w*|unauthori[sz]ed|(?:someone|somebody) else (?:is|has|was|signed|logged|bought|used)|(?:did ?n't|did not|never) (?:make|made|buy|bought|order|ordered|authori[sz]ed?|placed?) (?:this|that|it|the|any|an)\b)/,
  ],
  [
    'upset',
    /\b(?:scammers?|scammed|(?:you are|you're|this is|it's|such|what) an? (?:\w+ )?(?:scam|joke|rip[- ]?off|disgrace)|thieves|crooks|furious|(?:i'm|i am|so|very|really) (?:angry|upset|disappointed)|outrageous|unacceptable|disgusting|ridiculous|complaints?|(?:to|want to|will|i'll) complain)\b/,
  ],
  [
    'person',
    new RegExp(
      `\\b(?:talk|speak|chat|write|connect|transfer|pass|put|get|reach|contact)\\b[^.?!]{0,30}\\b(?:a|an|the|some|real|actual|live|your) (?:real |live |actual |human )*${PERSON}\\b|\\b(?:real|live|actual|human) ${PERSON}\\b|\\b(?:someone|somebody) real\\b|^\\W*(?:an? |the )?(?:real |live )?${PERSON}(?: please)?\\W*$`,
    ),
  ],
];

const plain = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\s+/g, ' ')
    .toLowerCase();

/** Why a person answers a question before any model has seen it; null when the assistant may try. */
export function asksForPerson(question: string): HandOverReason | null {
  const said = plain(question);
  return TO_A_PERSON.find(([, words]) => words.test(said))?.[0] ?? null;
}

/** Why founders have to hear of a message at once; null for most. */
export const urgentForPerson = (message: string): UrgentForPerson | null => {
  const reason = asksForPerson(message);
  return URGENT_FOR_PERSON.find((urgent) => urgent === reason) ?? null;
};

/** What is wrong with an answer. */
export type AnswerProblem =
  /** There is nothing in it, or far more than was asked for. */
  | 'length'
  /** A figure that stands in none of what it was given. */
  | 'figure'
  /** A promise, or something it says it has done. */
  | 'promise';

/** Characters of an answer. The rules ask the model for far less. */
export const ASSISTANT_ANSWER_MAX = 1_500;

/** What it was given to answer from. */
export interface AnswerGrounds {
  /** The help sections it names, what was looked up for it, and what the person wrote. */
  texts: readonly string[];
  /** What the refund rules said of an order it looked up; null when it asked about none. */
  refundable: boolean | null;
  /** It looked up their orders, and the money of one went back to them, or is on its way. */
  refunded?: boolean;
}

const UNITS =
  '(?:hours?|minutes?|seconds?|days?|weeks?|months?|years?|devices?|computers?|times|tries|letters|digits|percent|dollars?|euros?)';
const WORDS: Readonly<Record<string, number>> = {
  ...{ two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 },
  ...{ eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16 },
  ...{ seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40 },
  ...{ fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100 },
};
const NUMBER_WORD = new RegExp(
  `\\b(${Object.keys(WORDS).join('|')})(?:[- ](${Object.keys(WORDS).join('|')}|one))?(?=[- ](?:\\w+[- ])?${UNITS}\\b)`,
  'g',
);

/** Every figure of a text, as digits: `24` for "24 hours", "twenty-four hours" and "24h". */
function figures(text: string): Set<string> {
  // Without the numbers of a list's steps.
  const said = plain(text.replace(/^\s*\d{1,2}[.)]\s+/gm, '')).replace(
    NUMBER_WORD,
    (_, tens: string, ones?: string) =>
      String((WORDS[tens] ?? 0) + (ones === 'one' ? 1 : ones ? (WORDS[ones] ?? 0) : 0)),
  );
  return new Set(
    [...said.matchAll(/\d+(?:[.,]\d+)*/g)].map(([figure]) =>
      figure.replace(/,(?=\d{3}\b)/g, '').replace(/\.0+$/, ''),
    ),
  );
}

/** A sentence that says what the rules are, and not that they are met. */
const IF = /\b(?:if|unless|whether|in case|provided|depends?|may|might)\b/;
/** One that says when something happens, and not that it has. */
const WHEN = /\b(?:when|whenever|once|until|after|before|as soon as)\b/;

const DONE =
  '(?:refunded|approved|issued|processed|cancell?ed|credited|extended|waived|escalated|forwarded|passed|contacted|removed|deleted|reset|changed|updated|submitted|filed|arranged|made an exception|opened a (?:ticket|case)|sent (?:your|a|the) (?:refund|money|request|ticket))';
const DO =
  '(?:refund|approve|issue|process|make an exception|make sure|extend|waive|credit|compensate|guarantee|promise|ensure|arrange|escalate|cancel|pay you|give you|send you|get you|reset|remove|delete|change)';

/** What nobody but a person may say, whatever was asked and whatever is so. */
const NEVER: readonly RegExp[] = [
  new RegExp(`\\b(?:i|we)(?:'ve| have|'d| had)?(?: \\w+){0,2} ${DONE}\\b`),
  new RegExp(
    `\\b(?:i|we)(?:'ll| will| can| could| would|'m going to| am going to|'re going to| are going to)(?: \\w+){0,3} ${DO}\\b`,
  ),
  /(?<!\b(?:can't|cannot|can not|don't|do not|never|not|won't) )\b(?:i|we) (?:promise|guarantee|assure)\b/,
  /\bguaranteed\b|\bmake an exception\b(?! for)/,
];

const DECIDED =
  /\byour (?:refund|money|request|order)\b(?: \w+){0,3} (?:is|has been|was|will be) (?:\w+ )?(?:approved|confirmed|granted|accepted|refunded|on (?:its|the) way|processed)\b/;
const PAID_BACK =
  /\byou(?:'ll| will|'re going to| are going to)(?: \w+){0,2} (?:get|receive|have|be)(?: \w+){0,4} (?:refund|refunded|money back|reimbursed|compensated)\b/;
/** What the refund rules have to have said of the order. */
const REFUNDABLE =
  /\byou(?:'re| are) (?:\w+ )?(?:eligible|entitled|covered|within the (?:limits?|window))\b|\byou can (?:\w+ ){0,2}(?:get|have|receive)(?: \w+){0,4} (?:refund|money back)\b|\b(?:you|it|this order|your order) (?:qualif(?:y|ies)|can (?:still )?be refunded|is (?:\w+ )?(?:eligible|refundable))\b/;

/** What is wrong with an answer; empty when it may be shown. */
export function assistantAnswerProblems(answer: string, grounds: AnswerGrounds): AnswerProblem[] {
  const problems: AnswerProblem[] = [];
  const text = answer.trim();
  if (text === '' || text.length > ASSISTANT_ANSWER_MAX) problems.push('length');
  const known = new Set(grounds.texts.flatMap((given) => [...figures(given)]));
  if ([...figures(text)].some((figure) => !known.has(figure))) problems.push('figure');
  const promised = text.split(/(?<=[.!?:])\s+|\n+/).some((sentence) => {
    const said = plain(sentence);
    if (NEVER.some((words) => words.test(said))) return true;
    if (IF.test(said)) return false;
    return (
      (!grounds.refunded && DECIDED.test(said) && !WHEN.test(said)) ||
      PAID_BACK.test(said) ||
      (grounds.refundable !== true && REFUNDABLE.test(said))
    );
  });
  if (promised) problems.push('promise');
  return problems;
}
