import { FORM_PROMISE } from './lead-drafts';

/**
 * The first entries of the answer bank (plan 11.3, P22): what the model may draft an answer to a
 * question from. They are seeded as drafts (migration 0063), and a founder approves or rewrites
 * each one in the console before the model sees it. Each says only what the terms already say
 * (plan section 2, the Creator Terms and the Privacy Policy), and every figure is a slot.
 */
export interface AnswerText {
  /** One of `ANSWER_TOPICS` in @sp/domain. */
  topic: string;
  /** The question it answers, as a founder would file it. */
  question: string;
  answer: string;
}

export const ANSWER_DRAFTS: readonly AnswerText[] = [
  {
    topic: 'earnings',
    question: 'How much do I earn?',
    answer:
      'You get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy. The code on the paid order decides who earns.',
  },
  {
    topic: 'earnings',
    question: 'What is the launch boost?',
    answer:
      'Your first {{boost_sales}} cleared sales, each from a different buyer, pay {{boost_share}} of each sale after sales tax and card fees. We add the extra when a sale clears. After that, every sale pays {{creator_share}}.',
  },
  {
    topic: 'payouts',
    question: 'When do I get paid?',
    answer:
      'Your first payout goes out with a monthly batch once you have {{first_payout_min}} from sales that are at least {{first_payout_min_age_days}} days old, from {{first_payout_min_buyers}} or more different buyers, and your bank details are saved. After that we pay you every month in which your cleared balance is at least {{payout_min}}. A smaller balance rolls over to the next month and never expires.',
  },
  {
    topic: 'payouts',
    question: 'How do you pay, and what does it cost me?',
    answer:
      'By bank transfer, in US dollars. We pay our bank’s fee for sending it; your own bank may charge you for receiving it.\n\nYour dashboard asks for your bank details once you have a sale waiting. We never ask for them by email or chat.',
  },
  {
    topic: 'payouts',
    question: 'What about taxes?',
    answer:
      'We are the seller of the games, so we charge and pay the sales tax on them. What you earn is yours to report: you pay your own taxes on it where you live. An accountant there can tell you how.',
  },
  {
    topic: 'joining',
    question: 'How do I join, and what does it cost?',
    answer:
      'Joining is free. Sign in with the Twitch or YouTube account you stream from, and your code and links are ready in about a minute. There’s no application, no sales target, and you never have to buy anything.',
  },
  {
    topic: 'joining',
    question: 'Who can join, and how big does my channel have to be?',
    answer:
      'Any adult who runs a Twitch or YouTube channel of their own. There’s no minimum for followers or views: small and large channels earn the same share of each sale.',
  },
  {
    topic: 'games',
    question: 'Which games are they, and what do they cost?',
    answer:
      'A horror game that takes a series of streams to finish, a cozy platformer and a racing game, all for PC. Your code works on every one of them.\n\nThe horror game costs {{price.horror}}, or {{price_with_code.horror}} with a creator’s code. The prices of the others aren’t final yet.',
  },
  {
    topic: 'games',
    question: 'When do the games come out?',
    answer:
      'We don’t have a date to promise yet. You can join now: your viewers can sign up through your link to hear when a game is out, and each of them is credited to you. When it launches, we email them your link with your code on it.',
  },
  {
    topic: 'code_and_links',
    question: 'How do my code and my link work?',
    answer:
      'Your code takes {{code_discount}} off the price for your viewers, on every one of our games. Your link puts the code on the order for them, so nobody has to type it.\n\nThe code on the paid order decides who earns. A click or a visit without your code on the order counts for nobody. Your code never expires.',
  },
  {
    topic: 'referrals',
    question: 'What do I get for inviting another streamer?',
    answer:
      'You get {{referral_share}} of each sale made with their code, after sales tax and card fees, for as long as you both stay with us. It comes out of our part and never out of what they earn. We pay nothing for a sign-up by itself.\n\nYour invite link opens once you’ve been live with your own link.',
  },
  {
    topic: 'account',
    question: 'I can’t sign in. What do I do?',
    answer:
      'Sign in with the same Twitch or YouTube account you used to join. With Twitch, your email address has to be verified there, which you can check in your Twitch settings.\n\nIf it still doesn’t work, reply with what you see on the screen, and we’ll look into it.',
  },
  {
    topic: 'company',
    question: 'Who are you, and is this real?',
    answer:
      'We make games, and StreamerPay is our own store for them. Streamers earn a share of the sales their code brings in. Our company’s name and postal address are at the bottom of this email.\n\nJoining is free, you never have to buy anything, and we never ask for a password or for bank details by email.',
  },
  {
    topic: 'privacy',
    question: 'Where did you get my address?',
    answer: `You filled in our form for streamers, which said: “${FORM_PROMISE}” We don’t buy lists, and we don’t email people whose address someone else gave us. If you’d rather not hear from us, say so and we stop.`,
  },
];
