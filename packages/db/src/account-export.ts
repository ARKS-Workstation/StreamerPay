import type { Keyring, NoticeKind } from '@sp/domain';
import type postgres from 'postgres';

import { answerMail } from './answers';
import { BADGE_DEFAULTS, type BadgeSettings } from './badge';
import { dashboardSettings, type DashboardSettings } from './dashboard-settings';
import { overlaySettings, type OverlaySettings } from './overlay';
import type { PagePart } from './page-takedowns';
import { openReplyWords, type SealedReply } from './reply-record';
import { recipientState, type EmailPreferences, type SuppressionReason } from './suppressions';

/**
 * What a streamer gets when they export their data (plan 9.4; policy 22.2): their profile, codes,
 * channels and content, and what we wrote to each other. Left out, as the policy says (22.3): what
 * we keep against fraud, IP hashes and payout details, and with them the founders' notes.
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
  };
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
  /** Their record from the form they filled in before they had an account. */
  form: {
    name: string | null;
    email: string;
    filledInOn: string | null;
    channel: string | null;
  } | null;
}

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
    const [lead] = await tx<(NonNullable<CreatorExport['form']> & { id: string })[]>`
      SELECT id, name, email, form_date::text AS "filledInOn", channel_url_hint AS channel
      FROM leads WHERE creator_id = ${creatorId}
    `;
    const { id: leadId = null, ...form } = lead ?? {};

    const sent = await tx<
      { id: string; kind: string; sentAt: Date; to: string; template: string }[]
    >`
      SELECT id, kind, sent_at AS "sentAt", recipient AS to, template_id AS template FROM messages
      WHERE (creator_id = ${creatorId} OR lead_id = ${leadId}) AND sent_at IS NOT NULL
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
    const [badge] = await tx<BadgeSettings[]>`
      SELECT enabled, corner, size, opacity, sale_flash AS "saleFlash" FROM badge_settings
      WHERE creator_id = ${creatorId}
    `;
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
      badgeSettings: badge ? { ...badge } : { ...BADGE_DEFAULTS },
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
      },
      takenOffPage: await tx<CreatorExport['takenOffPage']>`
        SELECT part, platform_video_id AS video, reason AS why, taken_down_at AS at,
               put_back_at AS "putBackAt"
        FROM page_takedowns WHERE creator_id = ${creatorId} ORDER BY taken_down_at, id
      `,
      milestones: await tx<CreatorExport['milestones']>`
        SELECT event AS what, occurred_at AS at FROM funnel_events
        WHERE subject_id = ${creatorId} ORDER BY occurred_at, id
      `,
      form: lead ? (form as CreatorExport['form']) : null,
    };
  };
  return sql.begin(
    'ISOLATION LEVEL REPEATABLE READ READ ONLY',
    read,
  ) as Promise<CreatorExport | null>;
}

/** What was sealed with a key that we no longer have is left out, and the rest is not. */
async function readable<T>(read: () => T | Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}
