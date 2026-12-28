import { NUDGE_OFFER_DAYS } from '@sp/config';
import {
  freeCopies,
  NO_SALE_TEMPLATE_ID,
  noSaleKey,
  nothingSold,
  offerNudge,
  quietStreamers,
  STALL_TEMPLATE_ID,
  stalledSeries,
  stallKey,
  textKitFor,
  unsoldStreamers,
  type NamedGame,
  type StalledSeries,
  type TransactionalQueue,
} from '@sp/db';
import { offerText } from '@sp/domain';
import {
  NO_SALE_STEP,
  noSaleWords,
  STALL_NEXT_DRAFT,
  STALL_SOLD_DRAFT,
  stallWords,
} from '@sp/emails';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { RenderRefused, type NudgeTemplate } from './messages';
import { chosenWording, nextWording } from './wording';

/**
 * The two emails about what a streamer has not done or not had (plan 11.4, T33): a series that came
 * to a stop (P24), and three streams or videos without a sale. Once a day this looks for both. What
 * the message gate has something against is offered again the next day, for as long as it is news,
 * so that a streamer who had another email last week gets this one when its time has come.
 */

const DAY = 86_400_000;

export interface NudgeTriggerDeps {
  sql: postgres.Sql;
  /** Takes the send job, in the transaction that queues the message. */
  queue: TransactionalQueue;
  /** PUBLIC_ORIGIN, for the link to paste. */
  origin: string;
  clock?: () => Date;
}

/** What became of a streamer that a trigger was looked at for. */
type Outcome =
  /** Their email is on its way. */
  | 'queued'
  /** The gate has something against it today. */
  | 'blocked'
  /** Nothing to say, or no approved wording to say it with. */
  | 'nothing';

const SOLD = STALL_SOLD_DRAFT.step;
const NEXT = STALL_NEXT_DRAFT.step;
/** The step whose wordings are for a series like this one: with money to speak of, or without. */
const stallStep = ({ cents }: Pick<StalledSeries, 'cents'>): string => (cents > 0n ? SOLD : NEXT);

/** The tag of the links in the texts for a chat, so that their sales can be told apart (9.3). */
const CHAT_TAG = 'chat';

/** A streamer's text for their chat about a game, with their link in it. */
async function chatText(
  tx: postgres.TransactionSql,
  { creatorId, game, origin }: { creatorId: string; game: NamedGame; origin: string },
): Promise<string> {
  const [own] = await tx<{ code: string }[]>`
    SELECT code FROM creator_codes WHERE creator_id = ${creatorId} AND is_primary
  `;
  if (!own) throw new Error('a streamer without a code');
  const free = await freeCopies(tx, creatorId);
  return offerText(textKitFor(game, { code: own.code, free, origin }), CHAT_TAG);
}

type Offer = (
  tx: postgres.TransactionSql,
  about: { creatorId: string; now: Date; requestId: string },
) => Promise<Outcome>;

const offerNoSale =
  ({ queue }: Pick<NudgeTriggerDeps, 'queue'>): Offer =>
  async (tx, { creatorId, now, requestId }) => {
    if (!(await nothingSold(tx, { creatorId, now }))) return 'nothing';
    const wording = await nextWording(tx, NO_SALE_STEP);
    if (!wording) return 'nothing';
    const { status } = await offerNudge(tx, queue, {
      ...{ kind: 'nudge', creatorId, templateId: NO_SALE_TEMPLATE_ID, variantId: wording.id },
      ...{ idempotencyKey: noSaleKey(creatorId, now), requestId, now },
    });
    return status === 'queued' ? 'queued' : 'blocked';
  };

const offerStall =
  ({ queue }: Pick<NudgeTriggerDeps, 'queue'>): Offer =>
  async (tx, { creatorId, now, requestId }) => {
    const stall = await stalledSeries(tx, { creatorId, now });
    if (!stall || now.getTime() - stall.since.getTime() > NUDGE_OFFER_DAYS * DAY) return 'nothing';
    const wording = await nextWording(tx, stallStep(stall));
    if (!wording) return 'nothing';
    const { status } = await offerNudge(tx, queue, {
      ...{ kind: 'nudge', creatorId, templateId: STALL_TEMPLATE_ID, variantId: wording.id },
      ...{ idempotencyKey: stallKey(stall.lastContentId, now), requestId, now },
    });
    return status === 'queued' ? 'queued' : 'blocked';
  };

/** How many streamers each of the two found something to say to. */
export interface NudgeTriggerCounts {
  noSale: { queued: number; blocked: number };
  stall: { queued: number; blocked: number };
  /** Of the streamers who could not be looked at. They stopped nobody else. */
  failures: unknown[];
}

/**
 * Offers every email that is due by now. A streamer has one waiting at a time, so the one that may
 * bring a first sale comes before the one that suggests another game.
 */
export async function offerTriggeredNudges(
  { sql, queue, clock = () => new Date() }: NudgeTriggerDeps,
  requestId: string,
): Promise<NudgeTriggerCounts> {
  const now = clock();
  const counts: NudgeTriggerCounts = {
    ...{ noSale: { queued: 0, blocked: 0 }, stall: { queued: 0, blocked: 0 }, failures: [] },
  };
  const triggers = [
    { name: 'noSale', who: unsoldStreamers, offer: offerNoSale({ queue }) },
    { name: 'stall', who: quietStreamers, offer: offerStall({ queue }) },
  ] as const;
  for (const { name, who, offer } of triggers) {
    for (const creatorId of await who(sql, now)) {
      try {
        const outcome = await sql.begin(async (tx) => {
          // The streamer before anything of theirs, as everywhere.
          await tx`SELECT FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`;
          return offer(tx, { creatorId, now, requestId });
        });
        if (outcome !== 'nothing') counts[name][outcome] += 1;
      } catch (error) {
        counts.failures.push(error);
      }
    }
  }
  return counts;
}

export const nudgeTriggerJob = (deps: NudgeTriggerDeps) =>
  defineJob<Record<string, never>>({
    name: 'nudge-triggers',
    // By day in America, and before the evening in Europe.
    cron: '17 16 * * *',
    retryLimit: 1,
    retryDelaySeconds: 300,
    expireInSeconds: 1800,
    handler: async (_payload, { requestId, log }) => {
      const { failures, ...counts } = await offerTriggeredNudges(deps, requestId);
      log.info(counts, 'looked for streamers to write to');
      if (failures.length > 0) {
        throw new AggregateError(failures, 'a streamer could not be looked at');
      }
    },
  });

/**
 * What the email about a series says, read again as it goes out. Nothing is left to say once they
 * have had something about our games again, or there is no other game to suggest, or the money is
 * gone that its wording speaks of. One that speaks of none stays true when some has come in.
 */
export const stallTemplate: NudgeTemplate = {
  kind: 'nudge',
  words: async ({ creatorId, variantId }, { sql, origin, now }) => {
    if (!creatorId || !variantId) throw new RenderRefused('not an email to a streamer');
    const stall = await stalledSeries(sql, { creatorId, now });
    if (!stall) return null;
    const wording = await chosenWording(sql, variantId, SOLD, NEXT);
    if (wording.step === SOLD && stallStep(stall) !== SOLD) return null;
    const { title, next, sales, cents } = stall;
    const money = wording.step === SOLD ? { sales, cents } : { sales: 0, cents: 0n };
    const text = await chatText(sql, { creatorId, game: next, origin });
    return stallWords(wording, { game: title, nextGame: next.title, ...money, text }, { origin });
  },
};

/** What the email after three streams without a sale says: nothing, once there was one. */
export const noSaleTemplate: NudgeTemplate = {
  kind: 'nudge',
  words: async ({ creatorId, variantId }, { sql, origin, now }) => {
    if (!creatorId || !variantId) throw new RenderRefused('not an email to a streamer');
    const unsold = await nothingSold(sql, { creatorId, now });
    if (!unsold) return null;
    const { game, ...check } = unsold;
    const text = await chatText(sql, { creatorId, game, origin });
    const wording = await chosenWording(sql, variantId, NO_SALE_STEP);
    return noSaleWords(wording, { ...check, text }, { origin });
  },
};
