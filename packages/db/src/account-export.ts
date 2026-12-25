import {
  BREACH_CLAUSES,
  sameMailbox,
  SUPPORT_TOPIC_NAMES,
  type Keyring,
  type LicenceBreach,
  type LicenceOutcome,
  type NoticeKind,
  type SupportAuthor,
  type ThreadTopic,
} from '@sp/domain';
import type postgres from 'postgres';

import { answerMail } from './answers';
import { badgeSettings, type BadgeSettings } from './badge';
import type { LineState } from './balances';
import { dashboardSettings, type DashboardSettings } from './dashboard-settings';
import { dollars, inDollars, type Dollars } from './export-money';
import { overlaySettings, type OverlaySettings } from './overlay';
import type { PagePart } from './page-takedowns';
import { invitedStreamers, type InvitedStreamers } from './referrals';
import { openReplyWords, type SealedReply } from './reply-record';
import { saleRows, shownBalances, type SaleRow } from './shown-money';
import { openSupportWords, type SealedSupportMessage } from './support';
import { recipientState, type EmailPreferences, type SuppressionReason } from './suppressions';

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * What a streamer gets when they export their data (plan 9.4; policy 22.2): their profile, codes,
 * channels and content, what we wrote to each other, support included, and their money as their
 * dashboard shows it. Left out, as the policy says (22.3): what we keep against fraud, IP hashes and
 * payout details, and with them the founders' notes. Nothing in it tells who bought a game, or when
 * somebody they invited did something (Creator Terms 13.4, 36.18).
 */
export interface CreatorExport {
  profile: {
    email: string;
    /** The name in their page's address, `/c/<name>`. */
    pageName: string;
    signedUpAt: Date;
    status: 'active' | 'paused' | 'suspended';
    tier: 'limited' | 'full';
    emailsPausedUntil: Date | null;
  };
  /** The accounts they sign in with, and what those let us see. */
  signIns: {
    with: 'twitch' | 'google';
    id: string;
    permissions: string[];
    since: Date;
    lastAt: Date;
  }[];
  termsAccepted: { document: string; version: string; at: Date }[];
  dashboardSettings: DashboardSettings;
  badgeSettings: BadgeSettings;
  overlaySettings: Omit<OverlaySettings, 'version'>;
  emailChoices: EmailPreferences & { stopped: SuppressionReason | null };
  codes: { code: string; current: boolean; since: Date }[];
  channels: {
    platform: 'twitch' | 'youtube';
    id: string;
    name: string | null;
    displayName: string | null;
    picture: string | null;
    /** On Twitch, or subscribers on YouTube, when it last told us. */
    followers: number | null;
    provedAt: Date;
  }[];
  content: {
    live: { platform: 'twitch' | 'youtube'; live: boolean; since: Date }[];
    streams: {
      platform: 'twitch';
      id: string;
      title: string | null;
      game: string | null;
      startedAt: Date;
      endedAt: Date | null;
      averageViewers: number | null;
      gameLink: string;
    }[];
    videos: {
      platform: 'youtube';
      id: string;
      title: string | null;
      game: string | null;
      publishedAt: Date | null;
      seconds: number | null;
      short: boolean;
      gameLink: string;
    }[];
  };
  messages: {
    /** Our emails to them: an answer with its words, any other by the template it was made from. */
    fromUs: { sentAt: Date; to: string; template: string; subject?: string; text?: string }[];
    fromYou: { receivedAt: Date; from: string; subject: string | null; text: string | null }[];
    /** What we told them about our terms or their account, by email and on their dashboard. */
    notices: { at: Date; about: NoticeKind; subject: string; text: string; readAt: Date | null }[];
    /** What they wrote to support, and what a founder or the assistant answered. */
    support: SupportConversation[];
  };
  /** Copies of games whose licence we told them would end, and what came of it. */
  licenceCases: LicenceCaseRecord[];
  /** What a founder took off their page after a report. */
  takenOffPage: {
    part: PagePart;
    video: string | null;
    why: string;
    at: Date;
    putBackAt: Date | null;
  }[];
  /** What they did for the first time, and when. */
  milestones: { what: string; at: Date }[];
  money: {
    currency: 'USD';
    /** Every sale with their code, its launch boost, and what took one back, the newest first. */
    sales: {
      /** The day, in UTC. As on the dashboard, no closer than that: it is when somebody bought. */
      on: string;
      game: string;
      what: SaleRow['kind'];
      about: SaleRow['about'];
      amount: Dollars;
      state: LineState;
    }[];
    /** What the streamers they invited brought them, all of those together; null without any. */
    fromInvited: (Record<'pending' | 'cleared' | 'held' | 'paid', Dollars> & { asOf: Date }) | null;
    payouts: {
      /** The month that it is for. */
      month: string;
      amount: Dollars;
      status: 'approved' | 'exported' | 'paid' | 'failed';
      paidAt: Date | null;
      bankReference: string | null;
    }[];
  };
  invited: InvitedStreamers;
  /** Their record from the form they filled in before they had an account. */
  form: {
    name: string | null;
    email: string;
    filledInOn: string | null;
    channel: string | null;
  } | null;
  /**
   * Whether our invitation to another address led to this account. What we have about that address is
   * for whoever reads it: they can ask us for it from there.
   */
  invitedAtAnotherAddress: boolean;
}

/** One conversation with support, as whoever began it gets it. */
export interface SupportConversation {
  /** Its name in the subject of our emails. */
  reference: string;
  about: string;
  game: string | null;
  messages: {
    at: Date;
    from: 'you' | 'us' | 'assistant';
    subject: string | null;
    /** Null when we cannot open it any more. */
    text: string | null;
    /** Crash logs and system details went along. */
    withDetails: boolean;
  }[];
}

const WRITER = {
  buyer: 'you',
  founder: 'us',
  assistant: 'assistant',
} as const satisfies Record<SupportAuthor, string>;

/** Everything that somebody wrote to support and was told there, the oldest first. */
export async function supportConversations(
  sql: Sql,
  sealing: Keyring,
  userId: string,
): Promise<SupportConversation[]> {
  const threads = await sql<
    { id: string; reference: string; topic: ThreadTopic; game: string | null }[]
  >`
    SELECT t.id, t.reference, t.topic, g.title AS game
    FROM support_threads t
    LEFT JOIN orders o ON o.id = t.order_id
    LEFT JOIN entitlements e ON e.id = t.entitlement_id
    LEFT JOIN games g ON g.id = coalesce(o.game_id, e.game_id)
    WHERE t.buyer_user_id = ${userId} ORDER BY t.created_at, t.id
  `;
  const said = await sql<
    (SealedSupportMessage & {
      threadId: string;
      author: SupportAuthor;
      withDetails: boolean;
      at: Date;
    })[]
  >`
    SELECT m.id, m.thread_id AS "threadId", m.author, m.with_details AS "withDetails",
           m.created_at AS at, m.body_encrypted, m.body_key_version
    FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
    WHERE t.buyer_user_id = ${userId} ORDER BY m.created_at, m.id
  `;
  return threads.map(({ id, reference, topic, game }) => ({
    ...{ reference, about: SUPPORT_TOPIC_NAMES[topic], game },
    messages: said
      .filter(({ threadId }) => threadId === id)
      .map(({ at, author, withDetails, ...sealed }) => {
        const words = openSupportWords(sealing, sealed);
        const [subject, text] = [words?.subject ?? null, words?.text ?? null];
        return { at, from: WRITER[author], subject, text, withDetails };
      }),
  }));
}

/** A case about the licence of a copy (Game Licence 14), as its owner gets it. */
export interface LicenceCaseRecord {
  game: string;
  /** The point of the Game Licence that it is about. */
  clause: string;
  toldAt: Date;
  /** The day that our email named. */
  endsOn: Date;
  pausedAt: Date | null;
  endedAt: Date | null;
  outcome: LicenceOutcome | null;
}

/** The cases about somebody's copies, the oldest first. */
export async function licenceCaseRecords(sql: Sql, userId: string): Promise<LicenceCaseRecord[]> {
  const cases = await sql<(Omit<LicenceCaseRecord, 'clause'> & { breach: LicenceBreach })[]>`
    SELECT g.title AS game, k.breach, k.opened_at AS "toldAt", k.ends_on AS "endsOn",
           k.paused_at AS "pausedAt", k.ended_at AS "endedAt", k.outcome
    FROM licence_cases k JOIN entitlements e ON e.id = k.entitlement_id
    JOIN games g ON g.id = e.game_id
    WHERE e.user_id = ${userId} ORDER BY k.opened_at, k.id
  `;
  return cases.map(({ game, breach, ...about }) => ({
    ...{ game, clause: BREACH_CLAUSES[breach], ...about },
  }));
}

/** More sales than a file can hold, and the end of whatever goes wrong. */
const SALES_AT_MOST = 1_000_000;

/** All of it as of one moment. Null for somebody who has no streamer's account, or closed it. */
export async function exportCreator(
  sql: postgres.Sql,
  sealing: Keyring,
  { userId, now }: { userId: string; now: Date },
): Promise<CreatorExport | null> {
  const read = async (tx: postgres.TransactionSql): Promise<CreatorExport | null> => {
    const [row] = await tx<(CreatorExport['profile'] & { id: string })[]>`
      SELECT c.id, u.email, c.handle AS "pageName", c.created_at AS "signedUpAt", c.status, c.tier,
             c.paused_until AS "emailsPausedUntil"
      FROM creators c JOIN users u ON u.id = c.user_id
      WHERE c.user_id = ${userId} AND c.status <> 'closed'
    `;
    if (!row) return null;
    const { id: creatorId, ...profile } = row;
    const mail = await recipientState(tx, profile.email, now);
    const [linked] = await tx<(NonNullable<CreatorExport['form']> & { id: string })[]>`
      SELECT id, name, email, form_date::text AS "filledInOn", channel_url_hint AS channel
      FROM leads WHERE creator_id = ${creatorId}
    `;
    // Whoever they had the invitation from may have forwarded it: what is about another mailbox is not
    // for them to read (policy 22.3, 22.4).
    const lead = linked && sameMailbox(linked.email, profile.email) ? linked : null;
    const { id: leadId = null, ...form } = lead ?? {};

    const sent = await tx<
      { id: string; kind: string; sentAt: Date; to: string; template: string }[]
    >`
      SELECT id, kind, sent_at AS "sentAt", recipient AS to, template_id AS template FROM messages
      WHERE (creator_id = ${creatorId} OR lead_id = ${leadId} OR news_user_id = ${userId})
        AND sent_at IS NOT NULL
      ORDER BY sent_at, id
    `;
    const fromUs: CreatorExport['messages']['fromUs'] = [];
    for (const { id, kind, ...message } of sent) {
      const words = kind === 'reply' ? await readable(() => answerMail(tx, sealing, id)) : null;
      fromUs.push({ ...message, ...(words && { subject: words.subject, text: words.text }) });
    }
    const written = await tx<(SealedReply & { receivedAt: Date; from: string })[]>`
      SELECT id, received_at AS "receivedAt", sender AS from, body_encrypted, body_key_version
      FROM inbound_replies
      WHERE creator_id = ${creatorId} OR lead_id = ${leadId}
         OR (creator_id IS NULL AND lead_id IS NULL AND sender = ${profile.email})
      ORDER BY received_at, id
    `;
    const fromYou: CreatorExport['messages']['fromYou'] = [];
    for (const { receivedAt, from, ...sealed } of written) {
      const words = await readable(() => openReplyWords(sealing, sealed));
      fromYou.push({
        ...{ receivedAt, from, subject: words?.subject ?? null, text: words?.text ?? null },
      });
    }
    const { version: _, ...overlay } = await overlaySettings(tx, creatorId);

    return {
      profile,
      signIns: await tx<CreatorExport['signIns']>`
        SELECT provider AS with, provider_subject AS id, scopes AS permissions,
               created_at AS since, updated_at AS "lastAt"
        FROM oauth_identities WHERE user_id = ${userId} ORDER BY created_at, id
      `,
      termsAccepted: await tx<CreatorExport['termsAccepted']>`
        SELECT document, version, accepted_at AS at FROM terms_acceptances
        -- With what they agreed to before they closed this account and came back.
        WHERE user_id = ${userId}
           OR user_id IN (SELECT closed_user_id FROM creator_closures WHERE creator_id = ${creatorId})
        ORDER BY accepted_at, id
      `,
      dashboardSettings: await dashboardSettings(tx, creatorId),
      badgeSettings: await badgeSettings(tx, creatorId),
      overlaySettings: overlay,
      emailChoices: { stopped: mail.suppression, ...mail.preferences },
      codes: await tx<CreatorExport['codes']>`
        SELECT code, is_primary AS current, created_at AS since FROM creator_codes
        WHERE creator_id = ${creatorId} ORDER BY created_at, id
      `,
      channels: await tx<CreatorExport['channels']>`
        SELECT platform, platform_channel_id AS id, login AS name, display_name AS "displayName",
               avatar_url AS picture, followers, verified_at AS "provedAt"
        FROM channels WHERE creator_id = ${creatorId} ORDER BY verified_at, id
      `,
      content: {
        live: await tx<CreatorExport['content']['live']>`
          SELECT platform, is_live AS live, since FROM live_status
          WHERE creator_id = ${creatorId} ORDER BY platform
        `,
        streams: await tx<CreatorExport['content']['streams']>`
          SELECT s.platform, s.platform_stream_id AS id, s.title, g.title AS game,
                 s.started_at AS "startedAt", s.ended_at AS "endedAt", s.link_status AS "gameLink",
                 round(s.viewers_seen::numeric / nullif(s.viewer_looks, 0))::int AS "averageViewers"
          FROM streams s LEFT JOIN games g ON g.id = s.game_id
          WHERE s.creator_id = ${creatorId} ORDER BY s.started_at, s.id
        `,
        videos: await tx<CreatorExport['content']['videos']>`
          SELECT v.platform, v.platform_video_id AS id, v.title, g.title AS game,
                 v.published_at AS "publishedAt", v.duration_seconds AS seconds, v.is_short AS short,
                 v.link_status AS "gameLink"
          FROM videos v LEFT JOIN games g ON g.id = v.game_id
          WHERE v.creator_id = ${creatorId} ORDER BY v.published_at, v.id
        `,
      },
      messages: {
        fromUs,
        fromYou,
        notices: await tx<CreatorExport['messages']['notices']>`
          SELECT created_at AS at, kind AS about, subject, body AS text, read_at AS "readAt"
          FROM account_notices WHERE creator_id = ${creatorId} ORDER BY created_at, id
        `,
        support: await supportConversations(tx, sealing, userId),
      },
      licenceCases: await licenceCaseRecords(tx, userId),
      takenOffPage: await tx<CreatorExport['takenOffPage']>`
        SELECT part, platform_video_id AS video, reason AS why, taken_down_at AS at,
               put_back_at AS "putBackAt"
        FROM page_takedowns WHERE creator_id = ${creatorId} ORDER BY taken_down_at, id
      `,
      milestones: await tx<CreatorExport['milestones']>`
        SELECT event AS what, occurred_at AS at FROM funnel_events
        -- That somebody they invited became active is about that streamer (Creator Terms 36.18).
        WHERE subject_id = ${creatorId} AND event NOT LIKE 'referral.%' ORDER BY occurred_at, id
      `,
      money: await moneyOf(tx, creatorId, now),
      invited: await invitedStreamers(tx, creatorId),
      form: lead ? (form as CreatorExport['form']) : null,
      invitedAtAnotherAddress: linked !== undefined && !lead,
    };
  };
  return sql.begin(
    'ISOLATION LEVEL REPEATABLE READ READ ONLY',
    read,
  ) as Promise<CreatorExport | null>;
}

/** A streamer's money as their dashboard shows it (`shown-money.ts`), and their payouts. */
async function moneyOf(
  tx: postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<CreatorExport['money']> {
  const [{ rows }, { shares }] = [
    await saleRows(tx, { creatorId, now, limit: SALES_AT_MOST }),
    await shownBalances(tx, creatorId, now),
  ];
  return {
    currency: 'USD',
    sales: rows.map(({ at, game, kind, about, cents, state }) => ({
      ...{ on: at.toISOString().slice(0, 10), game: game.title, what: kind, about },
      ...{ amount: inDollars(cents), state },
    })),
    fromInvited: shares && {
      pending: inDollars(shares.pendingCents),
      cleared: inDollars(shares.clearedCents + shares.reservedCents + shares.inPayoutCents),
      held: inDollars(shares.heldCents),
      paid: inDollars(shares.paidCents),
      asOf: shares.asOf ?? now,
    },
    payouts: await tx<CreatorExport['money']['payouts']>`
      SELECT to_char(b.period, 'YYYY-MM') AS month, ${dollars(tx, tx`p.amount_cents`)} AS amount,
             CASE p.status WHEN 'included' THEN 'approved' ELSE p.status END AS status,
             p.paid_at AS "paidAt", p.bank_reference AS "bankReference"
      FROM payouts p JOIN payout_batches b ON b.id = p.batch_id
      -- A draft can still change, and is no payout yet.
      WHERE p.creator_id = ${creatorId} AND b.status <> 'draft' ORDER BY b.period, p.id
    `,
  };
}

/** What was sealed with a key that we no longer have is left out, and the rest is not. */
async function readable<T>(read: () => T | Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}
