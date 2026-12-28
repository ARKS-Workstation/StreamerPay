import { estimatedCardFee } from '@sp/config';
import type { Payment } from '@sp/integrations/fixtures';
import { bpsOf } from '@sp/ledger';

import type { Chance } from './chance';
import { comeBack, goOnToPay, priceOf, type Basket } from './checkout';
import type { Founders } from './founders';
import type { Letters } from './letters';
import { askForMoney, install, play, playOn, tellUs, type Bought } from './library';
import { newBuyer, onAir, type Buyer, type Streamer } from './people';
import { ASKED, DISPUTES, LETTERS, PER_10_000, REFUNDS, RISK, SALES, STRIPE } from './rates';
import { DAY, HOUR, MINUTE, SECOND } from './timeline';
import type { World } from './world';

/** What somebody does who comes to buy, or what is done to their payment. */
type Kind =
  /** They have the game, and that is all. */
  | 'keeps the game'
  /** They open the payment page and go away. */
  | 'leaves'
  | 'asks for a refund'
  | 'refunded by hand'
  | 'part refunded by hand'
  | 'disputed'
  | 'called stolen'
  /** A streamer, with their own code, from another account. */
  | 'own purchase'
  | 'paid twice'
  /** The same, on the page of an order that another one has taken the place of. */
  | 'paid for two orders'
  /** They had the game before. */
  | 'has it already'
  /** Software bought it, so a founder takes the sale back from its streamer (M2.24). */
  | 'taken back';

/** What is drawn for a story unless it says so. */
interface Choices {
  asked: (typeof ASKED)[number][0] | 'does not work';
  goesOn: boolean;
  syncs: boolean;
  slow: boolean;
  sentBack: boolean;
  buysAgain: boolean;
  inquiry: boolean;
  becomesDispute: boolean;
  part: boolean;
  played: boolean;
  won: boolean;
  feeBack: boolean;
  rest: boolean;
  unheard: boolean;
  sign: 'device' | 'address' | 'card';
  objects: boolean;
  writes: boolean;
  risk: (typeof RISK)[number][0];
}

export interface Story {
  kind: Kind;
  as?: Partial<Choices>;
}

/**
 * One of each thing that can happen, for a month that is too small to have all of them by chance: a
 * fault in any of them then shows in every run.
 */
export const EACH_ONCE: readonly Story[] = [
  { kind: 'keeps the game', as: { risk: 'elevated' } },
  { kind: 'keeps the game', as: { risk: 'highest' } },
  { kind: 'keeps the game', as: { writes: true } },
  { kind: 'asks for a refund', as: { asked: 'unplayed', slow: false, sentBack: false } },
  { kind: 'asks for a refund', as: { asked: 'unplayed', slow: true, sentBack: false } },
  { kind: 'asks for a refund', as: { asked: 'unplayed', sentBack: true, buysAgain: false } },
  { kind: 'asks for a refund', as: { asked: 'unplayed', sentBack: true, buysAgain: true } },
  { kind: 'asks for a refund', as: { asked: 'unplayed', sentBack: false, buysAgain: true } },
  { kind: 'asks for a refund', as: { asked: 'little played' } },
  { kind: 'asks for a refund', as: { asked: 'no playtime', syncs: true } },
  { kind: 'asks for a refund', as: { asked: 'no playtime', syncs: false } },
  { kind: 'asks for a refund', as: { asked: 'played long', goesOn: false } },
  { kind: 'asks for a refund', as: { asked: 'played long', goesOn: true } },
  { kind: 'asks for a refund', as: { asked: 'too late', goesOn: false } },
  { kind: 'asks for a refund', as: { asked: 'does not work' } },
  { kind: 'asks for a refund', as: { asked: 'little played', risk: 'elevated' } },
  { kind: 'refunded by hand' },
  { kind: 'part refunded by hand', as: { rest: false } },
  { kind: 'part refunded by hand', as: { rest: true } },
  { kind: 'disputed', as: { inquiry: false, part: false, won: false } },
  { kind: 'disputed', as: { inquiry: false, part: false, played: true, won: false } },
  { kind: 'disputed', as: { inquiry: false, part: false, won: true, feeBack: false } },
  { kind: 'disputed', as: { inquiry: false, part: false, won: true, feeBack: true } },
  { kind: 'disputed', as: { inquiry: false, part: false, won: true, risk: 'elevated' } },
  { kind: 'disputed', as: { inquiry: true, becomesDispute: false } },
  { kind: 'disputed', as: { inquiry: true, becomesDispute: true, part: false, won: false } },
  { kind: 'disputed', as: { inquiry: false, part: true, won: false } },
  { kind: 'called stolen', as: { sentBack: false } },
  { kind: 'called stolen', as: { sentBack: true } },
  { kind: 'own purchase', as: { sign: 'device', objects: false } },
  { kind: 'own purchase', as: { sign: 'address', objects: false } },
  { kind: 'own purchase', as: { sign: 'address', objects: true } },
  { kind: 'own purchase', as: { sign: 'card', objects: false } },
  { kind: 'paid twice' },
  { kind: 'paid for two orders' },
  { kind: 'paid for two orders', as: { unheard: true } },
  { kind: 'has it already' },
  { kind: 'taken back' },
];

/** A story by the rates of the month. */
export function anyStory(chance: Chance): Story {
  const { refundAsked, refundByHand, partByHand, disputed, warned } = PER_10_000;
  const { ownPurchase, paidTwice, takenBack } = PER_10_000;
  const others: [Kind, number][] = [
    ['asks for a refund', refundAsked],
    ['refunded by hand', refundByHand],
    ['part refunded by hand', partByHand],
    ['disputed', disputed],
    ['called stolen', warned],
    ['own purchase', ownPurchase],
    ['paid twice', paidTwice / 2],
    ['paid for two orders', paidTwice / 2],
    ['taken back', takenBack],
  ];
  const rest = 10_000 - others.reduce((sum, [, weight]) => sum + weight, 0);
  return { kind: chance.weighted([['keeps the game', rest], ...others]) };
}

/** A game that is theirs, and the payment for it. */
type Paid = Bought & { chargeId: string };

/** What a month has seen, by what it was: for its report. */
export type Tally = Map<string, number>;

/** Plays the stories of a month's buyers, one after another as their days go on. */
export class Stories {
  readonly tally: Tally = new Map();
  /** The latest buyers who kept what they bought. Some of them come again. */
  private readonly known: Buyer[] = [];

  constructor(
    private readonly world: World,
    private readonly streamers: readonly Streamer[],
    private readonly founders: Founders,
    private readonly letters: Letters,
  ) {}

  /** Somebody comes to buy. */
  async play({ kind, as = {} }: Story, chance: Chance): Promise<void> {
    this.count(kind);
    if (kind === 'own purchase') return this.ownPurchase(chance, as);
    const buyer = await this.whoBuys(chance);
    // A sale to take back is somebody's.
    const whose = kind === 'taken back' ? chance.one(this.streamers) : undefined;
    const basket = await this.basket(buyer, chance, whose);
    if (kind === 'leaves') return this.leaves(buyer, basket, chance);
    if (kind === 'paid twice') return this.paysTwice(buyer, [basket, basket], chance, as);
    if (kind === 'paid for two orders') {
      // They take the code off, or put one on, which makes it another order (M2.3).
      const { code } = chance.one(this.streamers);
      const other: Basket = { ...basket, code: basket.code ? null : { code, source: 'link' } };
      return this.paysTwice(buyer, [basket, other], chance, as);
    }

    const paid = await this.buys(buyer, basket, chance, as);
    if (!paid) return;
    if (as.writes ?? chance.happens(LETTERS.support * LETTERS.leftByAssistant)) {
      this.writes(paid, chance);
    }
    switch (kind) {
      case 'asks for a refund':
        return this.asks(paid, chance, as);
      case 'refunded by hand':
        await this.world.time.wait(chance.whole(1, 20) * DAY);
        this.world.standIn.refund(paid.chargeId);
        return;
      case 'part refunded by hand':
        return this.partBack(paid, chance, as);
      case 'disputed':
        return this.disputes(paid, chance, as);
      case 'called stolen':
        return this.calledStolen(paid, chance, as);
      case 'has it already':
        await this.world.time.wait(chance.whole(1, 5) * DAY);
        await this.buys(buyer, basket, chance, as);
        return;
      case 'taken back':
        await this.world.time.wait(chance.whole(2, 25) * DAY);
        if (whose) await this.founders.takesBack(whose, paid.orderId);
        return;
      default:
        this.keeps(buyer);
    }
  }

  private get byWeight() {
    return this.streamers.map((one) => [one, one.weight] as const);
  }

  count(what: string): void {
    this.tally.set(what, (this.tally.get(what) ?? 0) + 1);
  }

  private keeps(buyer: Buyer): void {
    this.known.push(buyer);
    if (this.known.length > 500) this.known.shift();
  }

  /** Mostly somebody new, and sometimes somebody who has another of the games. */
  private async whoBuys(chance: Chance): Promise<Buyer> {
    if (this.known.length > 0 && chance.happens(SALES.returning)) {
      const buyer = chance.one(this.known);
      if (buyer.games.size < SALES.games.length) return buyer;
    }
    return newBuyer(this.world, chance);
  }

  private async basket(buyer: Buyer, chance: Chance, streamer?: Streamer): Promise<Basket> {
    const open = SALES.games.filter(([game]) => !buyer.games.has(game));
    const game = chance.weighted(open);
    buyer.games.add(game);
    if (!streamer && !chance.happens(SALES.withCode)) return { game, code: null };
    const whose = streamer ?? chance.weighted(this.byWeight);
    const typed = chance.happens(SALES.typed);
    // Mostly they type in what they hear on the stream.
    if (typed && chance.happens(SALES.typedOnStream)) await onAir(this.world, whose);
    return { game, code: { code: whose.code, source: typed ? 'typed' : 'link' } };
  }

  /** What Stripe is told on its page, and what it makes of it. */
  private payment(buyer: Buyer, basket: Basket, chance: Chance, as: Partial<Choices>): Payment {
    const { country, state, taxBps } = buyer.place;
    const price = priceOf(basket);
    const tax = bpsOf(price, BigInt(taxBps));
    const total = price + tax;
    const abroad = country !== 'US';
    return {
      ...{ country, state, taxCents: Number(tax), card: { fingerprint: buyer.card, country } },
      riskLevel: as.risk ?? chance.weighted(RISK),
      settleLater: chance.happens(STRIPE.feeLater),
      fees: [
        {
          type: 'stripe_fee',
          // A card from abroad costs more, which is a part of the fee like the rest (plan 5.2).
          amount: Number(estimatedCardFee(total) + (abroad ? bpsOf(total, 150n) : 0n)),
          description: 'Stripe processing fees',
        },
        // What P2 leaves to the company: it is in no N.
        ...(country === 'GB' ? [{ type: 'tax', amount: 9, description: 'VAT' }] : []),
        ...(country === 'BR'
          ? [{ type: 'stripe_fee', amount: 27, description: 'Currency conversion fee' }]
          : []),
      ],
    };
  }

  /** Somebody whom neither the help pages nor the assistant could help. They write to us (14.1). */
  private writes({ buyer, orderId }: Bought & { buyer: Buyer }, chance: Chance): void {
    const { time } = this.world;
    this.count('writes to support');
    time.join(new Date(time.now.getTime() + chance.whole(1, 10 * 24) * HOUR), () =>
      this.letters.needsHelp(buyer, orderId),
    );
  }

  /** Goes on to Stripe's page. Null when our own page says that there is nothing to pay. */
  private async page(buyer: Buyer, basket: Basket): Promise<string | null> {
    const pressed = await goOnToPay(this.world, buyer, basket);
    if ('page' in pressed) return pressed.page;
    this.count(`turned away to ${pressed.instead}`);
    return null;
  }

  /** The buyer pays, in the way that people do. Null when they did not. */
  private async buys(
    buyer: Buyer,
    basket: Basket,
    chance: Chance,
    as: Partial<Choices>,
  ): Promise<Paid | null> {
    const { world } = this;
    const { time, standIn } = world;
    let page = await this.page(buyer, basket);
    if (!page) return null;
    if (chance.happens(SALES.cameBack)) {
      await time.wait(chance.whole(2, 25) * MINUTE);
      page = await this.page(buyer, basket);
      if (!page) return null;
    }
    await time.wait(chance.whole(40, 240) * SECOND);
    const payment = this.payment(buyer, basket, chance, as);
    if (chance.happens(SALES.declinedFirst)) {
      standIn.decline(page, { ...payment, card: { fingerprint: `${buyer.card}x` } });
      await time.wait(chance.whole(30, 120) * SECOND);
    }
    const { id: chargeId, metadata } = standIn.pay(page, payment);
    if (payment.settleLater) this.settles(chargeId, payment, chance);
    this.count('payments');
    if (chance.happens(SALES.waits)) {
      await time.wait(chance.whole(1, 4) * SECOND);
      await comeBack(world, buyer, basket.game);
    }
    return { orderId: metadata.order_id ?? '', game: basket.game, buyer, chargeId };
  }

  /** Stripe says what it took for the card, some time later. */
  private settles(chargeId: string, { fees }: Payment, chance: Chance): void {
    const { time, standIn } = this.world;
    const wait = chance.whole(5, STRIPE.feeWithinMinutes * 60) * SECOND;
    time.join(new Date(time.now.getTime() + wait), async () => {
      standIn.settle(chargeId, fees ? { fees } : {});
      this.world.stir();
    });
  }

  /** Nobody plays a game, or wants to be rid of it, before it is theirs: word of a payment can be late. */
  private async untilTheirs({ orderId }: Bought): Promise<void> {
    const { sql, time } = this.world;
    for (let looks = 0; looks < 3 * 24 * 4; looks += 1) {
      const licences = await sql`SELECT 1 FROM entitlements WHERE order_id = ${orderId}`;
      if (licences.length > 0) return;
      await time.wait(15 * MINUTE);
    }
    throw new Error(`the buyer of order ${orderId} paid three days ago, and has no game`);
  }

  private async leaves(buyer: Buyer, basket: Basket, chance: Chance): Promise<void> {
    const { time, standIn } = this.world;
    const page = await this.page(buyer, basket);
    if (!page || !chance.happens(0.2)) return;
    await time.wait(chance.whole(40, 240) * SECOND);
    standIn.decline(page, this.payment(buyer, basket, chance, {}));
  }

  private async paysTwice(
    buyer: Buyer,
    [before, after]: [Basket, Basket],
    chance: Chance,
    { unheard = false }: Partial<Choices>,
  ): Promise<void> {
    const { time, standIn } = this.world;
    const first = await this.page(buyer, before);
    await time.wait(3 * MINUTE);
    // Stripe does not close the first page when the buyer goes on to pay once more.
    standIn.fail(500, /expire$/, { retry: false });
    const second = await this.page(buyer, after);
    standIn.recover();
    if (!first || !second) return;
    let last: string | undefined;
    for (const [page, basket] of [[second, after] as const, [first, before] as const]) {
      await time.wait(chance.whole(40, 240) * SECOND);
      const payment = { ...this.payment(buyer, basket, chance, {}), settleLater: false };
      last = String(standIn.pay(page, payment).payment_intent);
      this.count('payments');
    }
    // The page of an order that has ended is not one that our own sweep looks at.
    if (unheard && last) this.world.neverHearOf(last);
  }

  private async ownPurchase(chance: Chance, as: Partial<Choices>): Promise<void> {
    const { world } = this;
    const streamer = chance.weighted(this.byWeight);
    const sign = as.sign ?? chance.one(['device', 'address', 'card'] as const);
    if (sign === 'card') {
      // The card is known as theirs once they have bought something with it themselves.
      const { userId, device, address, card } = streamer;
      const { place } = await newBuyer(world, chance);
      const self: Buyer = { userId, email: '', device, address, card, place, games: new Set() };
      const own = await this.buys(
        self,
        { game: chance.one(SALES.games)[0], code: null },
        chance,
        {},
      );
      if (own) await world.time.wait(2 * HOUR);
    }
    const buyer = await newBuyer(world, chance, { [sign]: streamer[sign] });
    const paid = await this.buys(buyer, await this.basket(buyer, chance, streamer), chance, as);
    if (!paid || !(as.objects ?? chance.happens(SALES.objects))) return;
    // It was somebody who lives with them, and a founder believes it.
    await world.time.wait(chance.whole(1, 9) * DAY);
    await this.founders.credits(streamer, paid.orderId);
    this.count('own purchase: counts after all');
  }

  private async asks(paid: Paid, chance: Chance, as: Partial<Choices>): Promise<void> {
    const { world } = this;
    const { time, standIn } = world;
    const does =
      as.asked ?? (chance.happens(REFUNDS.doesNotWork) ? 'does not work' : chance.weighted(ASKED));
    this.count(`asks: ${does}`);
    await time.wait(chance.whole(1, 72) * HOUR);
    await this.untilTheirs(paid);
    if (does === 'does not work') return this.tells(paid, 'not_working');
    if (does === 'little played') await play(world, paid, chance.whole(5, 110));
    if (does === 'played long') await play(world, paid, chance.whole(120, 900));
    const computer = does === 'no playtime' ? await install(world, paid) : null;
    if (does === 'too late') await time.wait(chance.whole(14, 18) * DAY);

    // The bank takes this one, or the way there takes days: the stand-in has one switch for it.
    const slow = as.slow ?? chance.happens(REFUNDS.slow);
    standIn.refundsPend = slow;
    const { answer } = await askForMoney(world, paid);
    standIn.refundsPend = false;
    this.count(`the rules say: ${answer}`);
    if (answer === 'approved') return this.after(paid, slow, chance, as);
    if (answer === 'decline' && (as.goesOn ?? chance.happens(REFUNDS.goOnToReview))) {
      return this.tells(paid, chance.happens(0.5) ? 'not_working' : 'legal_rights');
    }
    // They are asked to open the game once. Whoever never does has a person look after two days.
    if (answer !== 'sync' || !computer) return;
    if (!(as.syncs ?? !chance.happens(REFUNDS.neverSync))) return;
    await time.wait(chance.whole(1, 40) * HOUR);
    await playOn(world, computer, chance.whole(1, 30));
    const then = await askForMoney(world, paid);
    this.count(`and once they had opened it: ${then.answer}`);
  }

  /** What becomes of a refund that went to Stripe. */
  private async after(
    paid: Paid,
    slow: boolean,
    chance: Chance,
    as: Partial<Choices>,
  ): Promise<void> {
    const { time, standIn } = this.world;
    const refund = [...standIn.refunds.values()].find(({ charge }) => charge === paid.chargeId);
    if (!refund) return;
    if (as.buysAgain ?? chance.happens(0.1)) {
      await time.wait(chance.whole(1, 30) * HOUR);
      const { code } = chance.one(this.streamers);
      const again: Basket = { game: paid.game, code: { code, source: 'link' } };
      await this.buys(paid.buyer, again, chance, {});
      this.count('bought again after a refund');
    }
    if (slow) {
      await time.wait(chance.whole(1, 6) * DAY);
      standIn.succeedRefund(refund.id);
    }
    if (as.sentBack ?? chance.happens(REFUNDS.sentBack)) {
      await time.wait(chance.whole(2, 9) * DAY);
      standIn.failRefund(refund.id);
      this.count('refunds sent back by the bank');
    }
  }

  /** "The game doesn't work", or "Legal rights": a person has to look, or the queue's own rule. */
  private async tells(paid: Paid, path: 'not_working' | 'legal_rights'): Promise<void> {
    await tellUs(this.world, paid, path);
    this.count(`tells us: ${path}`);
  }

  private async partBack(
    { chargeId }: { chargeId: string },
    chance: Chance,
    as: Partial<Choices>,
  ): Promise<void> {
    const { time, standIn } = this.world;
    await time.wait(chance.whole(1, 12) * DAY);
    standIn.refund(chargeId, { amount: chance.whole(100, 700) });
    if (!(as.rest ?? chance.happens(0.5))) return;
    await time.wait(chance.whole(8, 12) * DAY);
    standIn.refund(chargeId);
  }

  private async calledStolen(
    { chargeId }: { chargeId: string },
    chance: Chance,
    as: Partial<Choices>,
  ): Promise<void> {
    const { time, standIn } = this.world;
    await time.wait(chance.whole(6, 120) * HOUR);
    standIn.warn(chargeId);
    if (!(as.sentBack ?? chance.happens(REFUNDS.sentBack))) return;
    // Ours went to Stripe as soon as its word had reached us.
    await time.wait(5 * DAY);
    const refund = [...standIn.refunds.values()].find(({ charge }) => charge === chargeId);
    if (refund?.status !== 'succeeded') return;
    standIn.failRefund(refund.id);
    this.count('refunds sent back by the bank');
  }

  /**
   * A dispute, as far as the bank goes. Our answer comes from the worker: the evidence when somebody
   * played the game, and otherwise the buyer keeps the money at once (P36 part 2). So only a payment
   * whose game was played can be won.
   */
  private async disputes(paid: Paid, chance: Chance, as: Partial<Choices>): Promise<void> {
    const { chargeId } = paid;
    const { time, standIn } = this.world;
    const played = as.played ?? as.won ?? chance.happens(DISPUTES.played);
    if (played) {
      await time.wait(chance.whole(5, 600) * MINUTE);
      await this.untilTheirs(paid);
      await play(this.world, paid, chance.whole(20, 600));
    }
    await time.wait(chance.whole(2, 14) * DAY);
    const charge = standIn.charges.get(chargeId);
    if (!charge) return;
    const inquiry = as.inquiry ?? chance.happens(DISPUTES.inquiry);
    const part = as.part ?? chance.happens(DISPUTES.part);
    const { id } = standIn.dispute(chargeId, {
      inquiry,
      reason: chance.one(['fraudulent', 'product_not_received', 'unrecognized']),
      ...(part ? { amount: Math.floor(charge.amount / 2) } : {}),
    });
    if (inquiry) {
      await time.wait(chance.whole(3, 5) * DAY);
      if (!(as.becomesDispute ?? chance.happens(DISPUTES.becomesDispute))) {
        standIn.winDispute(id);
        this.count('disputes: only a question');
        return;
      }
      standIn.withdraw(id);
    }
    await time.wait(chance.whole(4, 9) * DAY);
    // Nobody had played, so we have let the buyer keep the money.
    if (standIn.disputes.get(id)?.status === 'lost') return this.count('disputes: accepted');
    const won = as.won ?? chance.happens(DISPUTES.won);
    this.count(won ? 'disputes: won' : 'disputes: lost');
    if (!won) standIn.loseDispute(id);
    else {
      const feeBack = as.feeBack ?? chance.happens(DISPUTES.feeBack);
      standIn.winDispute(id, feeBack ? { feeCents: 1500 } : {});
    }
  }
}
