/**
 * What the simulated month assumes about people. The plan says how many founder-queue items a month of
 * 15,000 sales may bring (P36), and from which rate on it calls something suspicious. It does not say
 * how many buyers want their money back, for nobody knows that before the first sale. So each number
 * here names the place in the plan that it is taken from, or says that it is a guess. What the first
 * real weeks show belongs in their place.
 *
 * Nothing here is ever bent to make a run pass: a month with more than 40 items a week is a finding.
 */

/** Plan 15, Launch gate, and P36: at about 15,000 sales a month at most about 40 items a week. */
export const QUEUE_ITEMS_A_WEEK = 40;

/** How the month sells. */
export const SALES = {
  /** T5: the two small games are both expected to sell more copies than the horror game. */
  games: [
    ['horror', 28],
    ['cozy', 38],
    ['szr', 34],
  ],
  /**
   * T1: streamers bring the audience. Guess: 85 of 100 buyers have a code, and one in four of them
   * types it in instead of following a link.
   */
  withCode: 0.85,
  typed: 0.25,
  /** Guess: nine in ten who type it in do so while its streamer is live, or soon after. */
  typedOnStream: 0.9,
  /**
   * Plan 11.8, metric 5: about 330 to 1,700 streamers for the sales of Q4, which are 25 to 150 for
   * each. Here 60, and at least a few in a small month.
   */
  perStreamer: 60,
  fewestStreamers: 12,
  /** Guess: three in ten streamers came through another one's invitation (T17). */
  invited: 0.3,
  /** Guess: one buyer in eight has bought another of the games before, with the same account. */
  returning: 0.12,
  /** Guess: for each sale, so many more people open the payment page and leave. */
  leave: 0.2,
  /** Guess: of 100 buyers so many first have a card refused, or go back and press the button again. */
  declinedFirst: 0.04,
  cameBack: 0.05,
  /** Guess: three in ten are back on our own page before Stripe's message has done its work. */
  waits: 0.3,
  /** Guess: one in five whose sale was taken for their own purchase objects, and is right (8.4). */
  objects: 0.2,
} as const;

/** What Stripe does besides taking the money. All guesses: the types of its API allow each of them. */
export const STRIPE = {
  /**
   * The balance transaction, and with it the card fee, comes after the payment: within an hour, as
   * Stripe promises (docs.stripe.com, "Asynchronous capture").
   */
  feeLater: 0.05,
  feeWithinMinutes: 60,
  /** Of its messages to us: overtaken by others, sent twice, and never seen. */
  late: 0.05,
  twice: 0.04,
  lost: 0.01,
  /** It gives no answer when we ask how a payment stands. */
  away: 0.01,
} as const;

/** What becomes of a payment, for each 10,000 sales. */
export const PER_10_000 = {
  /**
   * Buyers who ask for a refund. From a refund rate of 15% on, plan 13 (P28) calls a code suspicious;
   * an ordinary month is taken to be at a third of that.
   */
  refundAsked: 500,
  /**
   * Refunds that somebody makes by hand at Stripe: in full, and in part, which P4 says still arrives
   * now and then. Guesses.
   */
  refundByHand: 3,
  partByHand: 1,
  /**
   * Buyers who dispute the payment at their bank. From a dispute rate of 1% on, plan 13 (P28) holds a
   * streamer's payouts; an ordinary month is taken to be at a third of that.
   */
  disputed: 30,
  /** A card network's word that the card was stolen, before a dispute (13). Guess. */
  warned: 10,
  /** A streamer's own purchase with their code, from another account (13, T53). Guess. */
  ownPurchase: 5,
  /** Sales that a founder takes back from their streamer, since nobody real bought them (8.6). Guess. */
  takenBack: 1,
  /** A second payment that slips through while Stripe cannot close the first page (6.4). Guess. */
  paidTwice: 2,
} as const;

/** How somebody who asks for a refund stands with the rules of plan 6.6, of each 100. Guesses. */
export const ASKED = [
  /** Inside the window, and never activated: at once. */
  ['unplayed', 30],
  /** Inside the window, under the limit, every device heard from: at once. */
  ['little played', 45],
  /** Activated, and we know nothing of any play: they open the game once, or stay away. */
  ['no playtime', 5],
  /** Over the limit, or after the window: declined. */
  ['played long', 12],
  ['too late', 8],
] as const;

/** What becomes of those requests. Guesses, but for the last one. */
export const REFUNDS = {
  /** Of those who are declined, so many say that the game does not work, or that the law helps them. */
  goOnToReview: 0.2,
  /** Of all who ask, so many begin with "The game doesn't work". */
  doesNotWork: 0.03,
  /** Of those who are asked to open the game once, so many never do: a person looks (P29). */
  neverSync: 0.25,
  /** A founder decides so many requests before the three days are over (P36 part 1). */
  founderFirst: 0.5,
  founderDeclines: 0.3,
  /** The buyer's bank sends the money back to us (Refund Policy 9.6). */
  sentBack: 0.01,
  /** The money is on its way for days before it arrives. */
  slow: 0.03,
} as const;

/** How a dispute goes on. Guesses. */
export const DISPUTES = {
  /** Only a question by the bank, which becomes a dispute or does not. */
  inquiry: 0.1,
  becomesDispute: 0.5,
  /** About a part of the payment only (P4). */
  part: 0.03,
  /** Somebody has played the game: the worker then answers with evidence, and else accepts (P36). */
  played: 0.4,
  /** Of those that we answer, the bank finds for us, and Stripe gives the fee back with it. */
  won: 0.4,
  feeBack: 0.5,
} as const;

/**
 * Radar's words for the payments (13). It blocks the highest risk by itself, unless somebody lets such
 * a payment through. Of a hundred payments two are taken to be elevated: a guess.
 */
export const RISK = [
  ['normal', 9_790],
  ['elevated', 200],
  ['highest', 1],
  ['not_assessed', 9],
] as const;

/** Where somebody buys, and the tax that is added there, in basis points. */
export interface Place {
  country: string;
  /** Where that decides the tax. */
  state: string | null;
  taxBps: number;
}

/** Guesses. */
export const PLACES: readonly (readonly [Place, number])[] = [
  [{ country: 'US', state: 'WA', taxBps: 1_035 }, 12],
  [{ country: 'US', state: 'TX', taxBps: 825 }, 14],
  [{ country: 'US', state: 'CA', taxBps: 0 }, 18],
  [{ country: 'CA', state: 'ON', taxBps: 1_300 }, 7],
  [{ country: 'GB', state: null, taxBps: 2_000 }, 10],
  [{ country: 'DE', state: null, taxBps: 1_900 }, 9],
  [{ country: 'SE', state: null, taxBps: 2_500 }, 5],
  [{ country: 'FR', state: null, taxBps: 2_000 }, 7],
  [{ country: 'BR', state: null, taxBps: 0 }, 8],
  [{ country: 'AE', state: null, taxBps: 500 }, 4],
  [{ country: 'JP', state: null, taxBps: 1_000 }, 6],
];

/** People who write to us. */
export const LETTERS = {
  /** Plan 11.2: the leads get their emails in weekly waves of 100 to 300. */
  leadsAWeek: 200,
  /** Guess: of 100 leads so many answer one of the two emails (E1 and E2). */
  answer: 0.06,
  /** What they write (11.3), of each 100. Guesses; each is drawn from the labelled set of M1b.8. */
  replies: [
    ['interested', 35],
    ['sent_channel_link', 15],
    ['question', 15],
    ['unsubscribe', 12],
    ['auto_reply', 10],
    ['not_a_streamer', 8],
    ['other', 3],
    ['hostile', 2],
  ],
  /**
   * Guess: of 100 buyers two write to support, and the assistant answers four of these five (T66:
   * founders see only the exceptions). The fifth comes to a person.
   */
  support: 0.02,
  leftByAssistant: 0.2,
} as const;

/** Two streamers of whom one invited the other (12.3). Guess. */
export const PAIRS = {
  /** They share a home, or are one person: a network or a browser in common. */
  alike: 0.03,
} as const;

/** Streamers who tell us where to send their money (7.4). */
export const PAYEES = {
  /** Guess: so many of all streamers have done it. */
  details: 0.6,
  /**
   * Guess: one in five of these does it in this month, and the others did before. Plan 15 has 15,000
   * sales a month in Q2 and about 50,000 in Q4, so from one quarter to the next the streamers nearly
   * double.
   */
  newThisMonth: 0.2,
  /**
   * Guess: so many of the new ones have a name like one on the sanctions lists, which a founder looks at.
   * By this volume we are taken to have the lists (O8). Until then a founder looks up each new name.
   */
  likeOneListed: 0.02,
} as const;
