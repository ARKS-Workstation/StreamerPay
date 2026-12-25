import { DecisionRefused, decideQueueItem, openQueueItems, type QueueItem } from '@sp/db';

import type { Chance } from './chance';
import { REFUNDS } from './rates';
import { followReviews } from './refund-desk';
import { DAY, HOUR } from './timeline';
import type { World } from './world';

/**
 * The founders, who work through their queue once a week, on Monday morning when its digest has come
 * (P36). Refund requests alone cannot always wait for that: every evening they look whether there are
 * some, and decide about half of them before the queue's own rule does.
 */
export class Founders {
  /** The requests that they leave to the rule. */
  private readonly left = new Set<string>();
  private stopped = false;

  private constructor(
    private readonly world: World,
    private readonly chance: Chance,
    private readonly founderId: string,
  ) {}

  static async join(world: World, chance: Chance): Promise<Founders> {
    const [founder] = await world.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('founder@group.test', 'founder@group.test') RETURNING id
      )
      INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
    `;
    const founders = new Founders(world, chance.apart('founders'), founder?.id ?? '');
    const { time } = world;
    const midnight = Math.ceil(time.now.getTime() / DAY) * DAY;
    time.join(new Date(midnight), async () => {
      while (!founders.stopped) {
        const monday = time.now.getUTCDay() === 1;
        await time.wait(9 * HOUR);
        if (monday) await founders.review();
        await time.wait(12 * HOUR);
        await founders.lookAtRefunds();
        await time.wait(3 * HOUR);
      }
    });
    // Whatever was decided, by them or by the queue's rule, is carried out (M2.18, by a job).
    time.join(new Date(midnight), async () => {
      while (!founders.stopped) {
        await followReviews(world);
        await time.wait(HOUR);
      }
    });
    return founders;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Everything that waits, the refund requests among it. */
  private async review(): Promise<void> {
    const { items } = await openQueueItems(this.world.worker, { limit: 1000 });
    for (const item of items) await this.decide(item);
  }

  private async lookAtRefunds(): Promise<void> {
    const { items } = await openQueueItems(this.world.worker, { limit: 1000 });
    for (const item of items) {
      if (item.kind !== 'review_refund' || this.left.has(item.id)) continue;
      if (this.chance.happens(REFUNDS.founderFirst)) await this.decide(item);
      else this.left.add(item.id);
    }
  }

  private async decide(item: QueueItem): Promise<void> {
    const { world, chance, founderId } = this;
    const by = { founderId, now: world.time.now, reason: 'Looked at in the simulated month' };
    const decision = await this.decisionFor(item, chance);
    world.stir();
    try {
      await decideQueueItem(world.web, item.id, { ...by, ...decision });
    } catch (error) {
      // The buyer has their money by now, and the console says so: nothing is left to do.
      if (!(error instanceof DecisionRefused) || item.kind !== 'failed_refund') throw error;
      await decideQueueItem(world.web, item.id, { ...by, decision: 'leave' });
    }
  }

  private async decisionFor(
    item: QueueItem,
    chance: Chance,
  ): Promise<{ decision: string; choice?: string }> {
    switch (item.kind) {
      case 'review_refund':
        return { decision: chance.happens(REFUNDS.founderDeclines) ? 'decline' : 'approve' };
      case 'failed_refund':
        // They find another way to pay the buyer back, or the buyer never answers.
        return { decision: chance.happens(0.7) ? 'paid_back' : 'leave' };
      case 'partial_refund':
        return { decision: 'keep_held' };
      case 'reconciliation':
        await this.putRight(item);
        return { decision: 'explain' };
      case 'invariant':
        return { decision: 'resolve' };
      case 'identity_check':
      case 'fraud_flag':
        return { decision: 'release' };
      case 'reply_check':
        return { decision: 'confirm' };
      case 'reply':
      case 'email_unblock':
        return { decision: 'done' };
      case 'variant_harm':
        return { decision: 'retire' };
      case 'account_case':
      case 'licence_case':
        return { decision: 'looked' };
      case 'support':
        return { decision: 'close' };
      case 'alert':
        return { decision: 'resolve' };
    }
  }

  /**
   * Somebody paid twice, and the item asks for the second payment to be refunded at Stripe. Or a
   * payment of a day ago is at Stripe and not here, for its message never came: Stripe sends it again.
   */
  private async putRight({ subject }: QueueItem): Promise<void> {
    const { standIn } = this.world;
    const id = subject.slice(subject.indexOf(':') + 1);
    const movement = standIn.transactions.get(id);
    if (movement?.type === 'charge') {
      const missed = standIn.charges.get(String(movement.source));
      return this.world.sendAgain(String(missed?.payment_intent));
    }
    const intent = standIn.intents.get(id);
    const charge = standIn.charges.get(String(intent?.latest_charge ?? ''));
    if (charge && !charge.refunded) standIn.refund(charge.id, { reason: 'duplicate' });
  }
}
