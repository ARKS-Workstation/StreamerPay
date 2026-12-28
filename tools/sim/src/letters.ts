import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { terms } from '@sp/config';
import { REPLY_SIGN_IN_STEP, sendSupportRequest } from '@sp/db';
import type { ReplyCategory } from '@sp/domain';
import {
  claudeClient,
  UnreadableMailError,
  type InboundMail,
  type InboundSource,
} from '@sp/integrations';
import { claudeMessage, claudeStub } from '@sp/integrations/fixtures/claude';

import { replyChecksJob } from '../../../apps/worker/src/founder-queue';
import { replyIntakeJob } from '../../../apps/worker/src/replies';
import { replyActionsJob, replyClassifyJob } from '../../../apps/worker/src/reply-classify';
import { replyDraftJob } from '../../../apps/worker/src/reply-draft';
import { supportWaitingJob } from '../../../apps/worker/src/support';
import type { Chance } from './chance';
import type { Buyer } from './people';
import { LETTERS } from './rates';
import { HOUR, MINUTE } from './timeline';
import { ORIGIN, type World } from './world';

/** A reply of the labelled set that the sorting is measured with (`tools/eval-replies`, M1b.8). */
interface KnownReply {
  id: string;
  category: ReplyCategory;
  subject: string;
  reply: string;
}

const EVAL = join(import.meta.dirname, '..', '..', 'eval-replies', 'fixtures');
const lines = <T>(file: string): T[] =>
  readFileSync(join(EVAL, file), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);

/** How the API ends an answer that it does not give, by what the set calls it. */
const UNANSWERED: Record<string, { stop_reason: 'refusal' | 'max_tokens' } | object> = {
  refused: { content: [], stop_reason: 'refusal' },
  cut_off: { content: [], stop_reason: 'max_tokens' },
  unreadable: { content: [] },
};

/**
 * The letters that reach us: leads who answer our emails (plan 11.3), and buyers who need a person
 * (14.1). What leads write comes from the labelled set, and Claude says of each what was recorded for
 * it; everything between the two is the worker's own. That set holds the hard cases on purpose, so
 * more of its replies end with a founder than real ones may.
 */
export class Letters implements InboundSource {
  readonly name = 'simulated';
  /** Which kinds of letters came, for the report. */
  readonly count = new Map<string, number>();
  private readonly mail = new Map<string, InboundMail>();
  private readonly replies = lines<KnownReply>('replies.jsonl');

  private constructor(
    private readonly world: World,
    private readonly chance: Chance,
  ) {}

  static async open(world: World, chance: Chance): Promise<Letters> {
    const letters = new Letters(world, chance.apart('letters'));
    // The email with the sign-in button goes out in words that a founder approved.
    await world.sql`
      UPDATE message_variants SET status = 'approved', signature = 'Alex', approved_at = now(),
        approved_by = (SELECT user_id FROM founders LIMIT 1)
      WHERE step = ${REPLY_SIGN_IN_STEP}
    `;
    letters.startJobs();
    return letters;
  }

  /** The jobs that read and answer mail, which look every minute there and twice an hour here. */
  private startJobs(): void {
    const { world } = this;
    const { jobs, clock, alerter, worker: sql } = world;
    const recorded = new Map(
      lines<{ id: string; answer?: object; unanswered?: string }>('answers.jsonl').map((one) => [
        one.id,
        one,
      ]),
    );
    const byWords = new Map(this.replies.map((one) => [one.reply, recorded.get(one.id)]));
    const { fetch } = claudeStub(({ body }) => {
      const asked = (body.messages as { content: string }[])[0]?.content ?? '{}';
      const answer = byWords.get(String((JSON.parse(asked) as { reply?: string }).reply));
      if (!answer) return { status: 400, type: 'invalid_request_error' };
      return answer.answer
        ? claudeMessage(JSON.stringify(answer.answer))
        : claudeMessage('', UNANSWERED[answer.unanswered ?? ''] ?? {});
    });
    const claude = claudeClient({
      ...{ apiKey: 'sk-ant-simulated', model: terms.ai_model, fetch },
      log: () => undefined,
    });
    const sealing = world.keys.sealing;
    const deps = { sql, queue: jobs, sealing, alerter, clock, claude };
    const twiceAnHour = {
      everyNth: 30,
      idle: () => this.world.time.now.getTime() > this.busyUntil,
    };
    jobs.add(replyDraftJob({ ...deps, ourHosts: ['streamerpay.example'] }));
    jobs.add(replyClassifyJob(deps));
    jobs.schedule(
      replyIntakeJob({
        ...{ sql, source: this, queue: jobs, sealing, clock },
        ownDomains: ['mail.streamerpay.example', 'news.streamerpay.example'],
      }),
      twiceAnHour,
    );
    // A minute after it, when what came is sorted: the ID of a reply has the real time in it, by which
    // one that is not sorted yet looks as if everybody had forgotten it.
    world.time.join(new Date(world.time.now.getTime() + MINUTE), async () =>
      jobs.schedule(replyActionsJob(deps), twiceAnHour),
    );
    jobs.schedule(replyChecksJob(sql, clock));
    jobs.schedule(supportWaitingJob({ sql, alerter, origin: ORIGIN, clock }), { everyNth: 24 });
  }

  private busyUntil = 0;

  /** The leads of a week of so many days, of whom some answer in the days after their emails. */
  wave(days: number): void {
    const { world, chance } = this;
    for (let lead = 0; lead < (LETTERS.leadsAWeek * days) / 7; lead += 1) {
      if (!chance.happens(LETTERS.answer)) continue;
      const after = chance.whole(1, 6 * 24 * 60) * MINUTE;
      const category = chance.weighted(LETTERS.replies);
      const reply = chance.one(this.replies.filter((one) => one.category === category));
      world.time.join(new Date(world.time.now.getTime() + after), () => this.answers(reply));
    }
  }

  /** A lead who had an email from us writes back. */
  private async answers({ category, subject, reply }: KnownReply): Promise<void> {
    const { world, mail } = this;
    const id = randomUUID();
    const from = `lead.${id}@streamer.test`;
    await world.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status, created_at)
      VALUES (${from}, ${from}, ${randomUUID()}, true, 'in_sequence', ${world.time.now})
    `;
    this.note(`reply: ${category}`);
    mail.set(id, {
      ...{ id, from, subject, text: reply, html: null, attachments: 0, headers: [] },
      ...{ receivedAt: world.time.now, senderCheck: 'pass' },
    });
    this.busyUntil = world.time.now.getTime() + 6 * HOUR;
  }

  /** A buyer writes on the form of the help pages: the assistant could not help them. */
  async needsHelp({ userId }: Buyer, orderId: string): Promise<void> {
    const { world, chance } = this;
    const topic = chance.weighted([
      ['not_working', 3],
      ['activation', 3],
      ['refunds', 2],
      ['other', 2],
    ] as const);
    const sent = await sendSupportRequest(
      world.web,
      world.keys.sealing,
      {
        ...{
          userId,
          topic,
          about: orderId,
          key: randomUUID(),
          withDetails: topic === 'not_working',
        },
        text: 'I have read the help page, and it still does not work. What can I do?',
      },
      world.time.now,
    );
    if (sent.status !== 'sent') throw new Error('support did not take a letter');
    this.note(`support: ${topic}`);
  }

  private note(what: string): void {
    this.count.set(what, (this.count.get(what) ?? 0) + 1);
  }

  // What the worker's intake asks of the mailbox.

  async waiting(limit: number): Promise<string[]> {
    return [...this.mail.keys()].slice(0, limit);
  }

  async read(id: string): Promise<InboundMail> {
    const mail = this.mail.get(id);
    if (!mail) throw new UnreadableMailError('it is not here');
    return mail;
  }

  async done(id: string): Promise<void> {
    this.mail.delete(id);
  }
}
