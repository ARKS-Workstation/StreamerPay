import {
  HAND_OVER_REASONS,
  LICENCE_BREACHES,
  LICENCE_OUTCOMES,
  SENDER_CHECKS,
  SUPPORT_AUTHORS,
  SUPPORT_STARTS,
  THREAD_TOPICS,
} from '@sp/domain';
import { OVERLAY_COUNTERS, OVERLAY_PLACES } from '@sp/domain/overlay';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { bytea } from './columns';
import { entitlements, games, orders } from './commerce';
import { messages } from './messages';
import { creatorCodes, creators, users } from './people';

/** Typed views of the tables created by migrations/0012_monitoring_ops.sql. */

const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);
const linkStatus = () =>
  text('link_status', { enum: ['unknown', 'ok', 'missing', 'fixed'] })
    .notNull()
    .default('unknown');

export const liveStatus = pgTable(
  'live_status',
  {
    creatorId: uuid('creator_id')
      .notNull()
      .references(() => creators.id),
    platform: text('platform', { enum: ['twitch', 'youtube'] }).notNull(),
    isLive: boolean('is_live').notNull(),
    since: at('since').notNull(),
    maybeLiveUntil: at('maybe_live_until'),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.creatorId, t.platform] })],
);

export const streams = pgTable('streams', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  platform: text('platform', { enum: ['twitch'] }).notNull(),
  /** The channel it was on (0052). */
  platformChannelId: text('platform_channel_id').notNull(),
  platformStreamId: text('platform_stream_id').notNull(),
  gameId: uuid('game_id').references(() => games.id),
  /** When there was last a sign that it is being played (0300); null while it is only a guess. */
  gameSeenAt: at('game_seen_at'),
  title: text('title'),
  startedAt: at('started_at').notNull(),
  endedAt: at('ended_at'),
  evidence: jsonb('evidence').notNull(),
  linkStatus: linkStatus(),
  /** Since when it says so (0091); null while nothing is known. */
  linkStatusAt: at('link_status_at'),
  /** The recap email that has the text for it, while it is missing (0262). */
  linkRecapId: uuid('link_recap_id').references(() => messages.id, { onDelete: 'set null' }),
  refreshedAt: at('refreshed_at').notNull().defaultNow(),
  /** How many were watching at each look, all together, and how many looks that was (0150). */
  viewersSeen: bigint('viewers_seen', { mode: 'number' }).notNull().default(0),
  viewerLooks: integer('viewer_looks').notNull().default(0),
});

export const videos = pgTable('videos', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  platform: text('platform', { enum: ['youtube'] }).notNull(),
  /** The channel it is on (0055). */
  platformChannelId: text('platform_channel_id').notNull(),
  platformVideoId: text('platform_video_id').notNull(),
  gameId: uuid('game_id').references(() => games.id),
  title: text('title'),
  publishedAt: at('published_at'),
  durationSeconds: integer('duration_seconds'),
  isShort: boolean('is_short').notNull().default(false),
  evidence: jsonb('evidence').notNull(),
  linkStatus: linkStatus(),
  /** Since when it says so (0091); null while nothing is known. */
  linkStatusAt: at('link_status_at'),
  /** The recap email that has the text for it, while it is missing (0262). */
  linkRecapId: uuid('link_recap_id').references(() => messages.id, { onDelete: 'set null' }),
  /** The next look at its description, and the looks in a row without a working link (0058). */
  linksDueAt: at('links_due_at').notNull().defaultNow(),
  linksLooks: smallint('links_looks').notNull().default(0),
  /** For a Short alone: whether its text gives the code. */
  codeInText: boolean('code_in_text'),
  refreshedAt: at('refreshed_at').notNull().defaultNow(),
});

export const visits = pgTable('visits', {
  id: id(),
  codeId: uuid('code_id')
    .notNull()
    .references(() => creatorCodes.id),
  trackingTag: text('tracking_tag'),
  gameId: uuid('game_id').references(() => games.id),
  occurredAt: at('occurred_at').notNull().defaultNow(),
  ipHmac: text('ip_hmac'),
  keyVersion: smallint('key_version'),
  deviceHash: text('device_hash'),
  browserFamily: text('browser_family'),
  /** Somebody else than the streamer opened the link (0090). */
  fromViewer: boolean('from_viewer').notNull().default(false),
});

/**
 * How many visits there were that are no longer in the log (0057). The view `visit_counts` has them
 * together with those that are.
 */
export const visitTotals = pgTable('visit_totals', {
  codeId: uuid('code_id')
    .notNull()
    .references(() => creatorCodes.id),
  trackingTag: text('tracking_tag'),
  gameId: uuid('game_id').references(() => games.id),
  day: date('day', { mode: 'string' }).notNull(),
  visits: integer('visits').notNull(),
});

export const commandHits = pgTable(
  'command_hits',
  {
    codeId: uuid('code_id')
      .notNull()
      .references(() => creatorCodes.id),
    command: text('command', { enum: ['game', 'code', 'earn'] }).notNull(),
    minute: at('minute').notNull(),
    count: integer('count').notNull(),
    verified: boolean('verified').notNull(),
  },
  (t) => [primaryKey({ columns: [t.codeId, t.command, t.minute] })],
);

/** Why a sign-up does not count for the streamer (T57): a throwaway address, or a network's burst. */
export const NOTIFY_UNCOUNTED = ['disposable', 'ip_burst'] as const;
export type NotifyUncounted = (typeof NOTIFY_UNCOUNTED)[number];

export const notifySignups = pgTable('notify_signups', {
  id: id(),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  /** 0037: where its emails go; the normalized form only says who is one person. */
  email: text('email').notNull(),
  emailNormalized: text('email_normalized').notNull(),
  creatorCodeId: uuid('creator_code_id').references(() => creatorCodes.id),
  confirmTokenHash: text('confirm_token_hash').notNull(),
  /** 0037: why it does not count for the streamer (T57); null when it does. */
  uncounted: text('uncounted', { enum: NOTIFY_UNCOUNTED }),
  /** 0037: the wording of the consent sentence the person saw. */
  consentVersion: smallint('consent_version').notNull(),
  confirmedAt: at('confirmed_at'),
  unsubscribedAt: at('unsubscribed_at'),
  ipHmac: text('ip_hmac'),
  ipKeyVersion: smallint('ip_key_version'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const overlayTokens = pgTable('overlay_tokens', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  tokenHash: text('token_hash').notNull(),
  /** The key that its secret comes from (0130). */
  keyVersion: smallint('key_version').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  revokedAt: at('revoked_at'),
});

/** What a streamer set about their overlay (0130; design 8.3). No row means the defaults. */
export const overlaySettings = pgTable('overlay_settings', {
  creatorId: uuid('creator_id')
    .primaryKey()
    .references(() => creators.id),
  alertAt: text('alert_at', { enum: OVERLAY_PLACES }).notNull().default('top_center'),
  counterAt: text('counter_at', { enum: OVERLAY_PLACES }).notNull().default('top_right'),
  counter: text('counter', { enum: [...OVERLAY_COUNTERS, 'off'] }),
  calm: boolean('calm').notNull().default(false),
  countedFrom: at('counted_from'),
  version: integer('version').notNull().default(1),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

/** `escalated`: a person has to answer, and nobody has. */
export const SUPPORT_STATUSES = ['open', 'answered', 'escalated', 'closed'] as const;

export const supportThreads = pgTable('support_threads', {
  id: id(),
  buyerUserId: uuid('buyer_user_id')
    .notNull()
    .references(() => users.id),
  orderId: uuid('order_id').references(() => orders.id),
  answeredBy: text('answered_by', { enum: ['assistant', 'founder'] }),
  status: text('status', { enum: SUPPORT_STATUSES }).notNull().default('open'),
  createdAt: at('created_at').notNull().defaultNow(),
  /** Its last message, from which it is kept for 24 months. */
  updatedAt: at('updated_at').notNull().defaultNow(),
  /** 0200: its short name in the subject of our emails. */
  reference: text('reference').notNull().unique(),
  topic: text('topic', { enum: THREAD_TOPICS }).notNull(),
  began: text('began', { enum: SUPPORT_STARTS }).notNull(),
  /** The copy it is about. */
  entitlementId: uuid('entitlement_id').references(() => entitlements.id),
  /** Since when it waits for a founder; null unless it is `escalated`. */
  waitingSince: at('waiting_since'),
});

/** 0200: what was said in a support conversation, each message sealed for itself. */
export const supportMessages = pgTable('support_messages', {
  id: uuid('id').primaryKey(),
  threadId: uuid('thread_id')
    .notNull()
    .references(() => supportThreads.id, { onDelete: 'cascade' }),
  author: text('author', { enum: SUPPORT_AUTHORS }).notNull(),
  bodyEncrypted: bytea('body_encrypted').notNull(),
  bodyKeyVersion: smallint('body_key_version').notNull(),
  /** Its writer let us look at the crash logs and devices of the copy. */
  withDetails: boolean('with_details').notNull().default(false),
  formKey: uuid('form_key').unique(),
  /** One that came by email: the source's ID for it, and what was found about its sender. */
  providerMessageId: text('provider_message_id').unique(),
  senderCheck: text('sender_check', { enum: SENDER_CHECKS }),
  /** A founder's: whose, the first name under it, and the queue item it decided. */
  sentBy: uuid('sent_by').references(() => users.id),
  signature: text('signature'),
  queueItemId: uuid('queue_item_id').references(() => founderQueueItems.id, {
    onDelete: 'set null',
  }),
  createdAt: at('created_at').notNull(),
});

/** 0201: what became of a question to the AI assistant, and what it cost. */
export const assistantQuestions = pgTable('assistant_questions', {
  messageId: uuid('message_id')
    .primaryKey()
    .references(() => supportMessages.id, { onDelete: 'cascade' }),
  threadId: uuid('thread_id')
    .notNull()
    .references(() => supportThreads.id, { onDelete: 'cascade' }),
  askedAt: at('asked_at').notNull(),
  /** Null while it is being answered. */
  outcome: text('outcome', { enum: ['answered', 'handed_over'] }),
  reason: text('reason', { enum: HAND_OVER_REASONS }),
  answerId: uuid('answer_id')
    .unique()
    .references(() => supportMessages.id, { onDelete: 'cascade' }),
  sections: text('sections').array().notNull().default([]),
  flow: text('flow'),
  requests: smallint('requests').notNull().default(0),
  /** Millionths of a cent. */
  costMicrocents: bigint('cost_microcents', { mode: 'bigint' }).notNull(),
  endedAt: at('ended_at'),
});

/** 0281: what each answer of the last days cost, also of somebody who has deleted their account since. */
export const assistantCosts = pgTable('assistant_costs', {
  /** The question's `messageId`, which may be gone. */
  questionId: uuid('question_id').primaryKey(),
  askedAt: at('asked_at').notNull(),
  costMicrocents: bigint('cost_microcents', { mode: 'bigint' }).notNull(),
});

/** 0202: ending the licence of a copy, from the email that says so (Game Licence 14). */
export const licenceCases = pgTable('licence_cases', {
  id: id(),
  entitlementId: uuid('entitlement_id')
    .notNull()
    .references(() => entitlements.id),
  threadId: uuid('thread_id')
    .notNull()
    .unique()
    .references(() => supportThreads.id, { onDelete: 'cascade' }),
  breach: text('breach', { enum: LICENCE_BREACHES }).notNull(),
  openedAt: at('opened_at').notNull(),
  openedBy: uuid('opened_by')
    .notNull()
    .references(() => users.id),
  /** The day that the email names, by its beginning in UTC. */
  endsOn: at('ends_on').notNull(),
  pausedAt: at('paused_at'),
  /** When a founder last did something about it, or looked at it. */
  lookedAt: at('looked_at').notNull(),
  endedAt: at('ended_at'),
  outcome: text('outcome', { enum: LICENCE_OUTCOMES }),
});

export const runtimeSwitches = pgTable('runtime_switches', {
  name: text('name').primaryKey(),
  isOn: boolean('is_on').notNull().default(true),
  changedBy: uuid('changed_by').references(() => users.id),
  changedAt: at('changed_at').notNull().defaultNow(),
  // The status banner row only (0018).
  message: text('message'),
  level: text('level', { enum: ['info', 'warning', 'danger'] }),
  link: text('link'),
});

export const FOUNDER_QUEUE_KINDS = [
  'fraud_flag',
  'review_refund',
  'reply',
  'reconciliation',
  'partial_refund',
  'support',
  'identity_check',
  'invariant',
  'alert',
  'reply_check',
  'email_unblock',
  'variant_harm',
  'failed_refund',
  'account_case',
  'licence_case',
  'payee_check',
  'payee_hold',
  'new_details',
] as const;

export const founderQueueItems = pgTable('founder_queue_items', {
  id: id(),
  kind: text('kind', { enum: FOUNDER_QUEUE_KINDS }).notNull(),
  subject: text('subject').notNull(),
  evidence: jsonb('evidence').notNull().default({}),
  defaultAction: text('default_action'),
  defaultAt: at('default_at'),
  status: text('status', { enum: ['open', 'resolved', 'defaulted', 'cleared'] })
    .notNull()
    .default('open'),
  resolution: text('resolution'),
  resolvedBy: uuid('resolved_by').references(() => users.id),
  resolvedAt: at('resolved_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  /** 0060: founders are told at once, not in the weekly digest. */
  urgent: boolean('urgent').notNull().default(false),
});

/** Who has had which week's founder digest (migrations/0060_founder_queue.sql). */
export const founderDigests = pgTable(
  'founder_digests',
  {
    /** The Monday the digest belongs to. */
    week: date('week', { mode: 'string' }).notNull(),
    founderId: uuid('founder_id')
      .notNull()
      .references(() => users.id),
    outcome: text('outcome', { enum: ['sent', 'unreachable'] }).notNull(),
    recordedAt: at('recorded_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.week, t.founderId] })],
);

export const accountSightings = pgTable('account_sightings', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  kind: text('kind', { enum: ['device', 'ip'] }).notNull(),
  valueHash: text('value_hash').notNull(),
  keyVersion: smallint('key_version'),
  seenAt: at('seen_at').notNull().defaultNow(),
});

/** The worker's last heartbeat (migrations/0014_worker_heartbeats.sql). */
export const workerHeartbeats = pgTable('worker_heartbeats', {
  worker: text('worker').primaryKey(),
  beatAt: at('beat_at').notNull(),
});

/** Rate-limit counters (migrations/0015_rate_limits.sql). */
export const rateLimitHits = pgTable(
  'rate_limit_hits',
  {
    bucket: text('bucket').notNull(),
    windowStart: at('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.bucket, t.windowStart] })],
);

/** Inbound webhook events, stored once by provider and message ID (0019). */
export const providerEvents = pgTable('provider_events', {
  provider: text('provider', { enum: ['resend', 'twitch', 'youtube'] }).notNull(),
  eventId: text('event_id').notNull(),
  type: text('type').notNull(),
  payload: jsonb('payload').notNull(),
  receivedAt: at('received_at').notNull().defaultNow(),
  processedAt: at('processed_at'),
});

/** Founder alert incidents, one open per key (0020). */
export const alertIncidents = pgTable('alert_incidents', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  key: text('key').notNull(),
  title: text('title').notNull(),
  detail: jsonb('detail').notNull().default({}),
  openedAt: at('opened_at').notNull(),
  lastSeenAt: at('last_seen_at').notNull(),
  notifiedAt: at('notified_at'),
  clearedAt: at('cleared_at'),
});

export const EVENTSUB_TYPES = [
  'stream.online',
  'stream.offline',
  'channel.update',
  'user.authorization.revoke',
] as const;

/** What we ask Twitch's EventSub to tell us (0050). */
export const eventsubSubscriptions = pgTable('eventsub_subscriptions', {
  id: id(),
  type: text('type', { enum: EVENTSUB_TYPES }).notNull(),
  creatorId: uuid('creator_id').references(() => creators.id),
  twitchUserId: text('twitch_user_id'),
  wanted: boolean('wanted').notNull().default(true),
  twitchId: text('twitch_id'),
  confirmedAt: at('confirmed_at'),
  settings: text('settings'),
  waitingSince: at('waiting_since').notNull().defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
  lastError: text('last_error'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** What is to be done after a stream of ours has ended, and whether it has been (0052). */
export const streamFollowups = pgTable(
  'stream_followups',
  {
    streamId: uuid('stream_id')
      .notNull()
      .references(() => streams.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['activation_check', 'recap'] }).notNull(),
    dueAt: at('due_at').notNull(),
    doneAt: at('done_at'),
  },
  (t) => [primaryKey({ columns: [t.streamId, t.kind] })],
);

/** What we ask YouTube's WebSub hub to tell us (0054). */
export const websubSubscriptions = pgTable('websub_subscriptions', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  channelId: text('channel_id').notNull(),
  callbackId: uuid('callback_id').notNull().defaultRandom(),
  wanted: boolean('wanted').notNull().default(true),
  confirmedAt: at('confirmed_at'),
  leaseUntil: at('lease_until'),
  settings: text('settings'),
  waitingSince: at('waiting_since').notNull().defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
  lastError: text('last_error'),
  createdAt: at('created_at').notNull().defaultNow(),
  /** When the channel's latest uploads were last looked through, and when that is due (0056). */
  polledAt: at('polled_at'),
  nextPollAt: at('next_poll_at').notNull().defaultNow(),
});

/** The YouTube streams and premieres that are on or announced, until they are over (0056). */
export const youtubeBroadcasts = pgTable('youtube_broadcasts', {
  platformVideoId: text('platform_video_id').primaryKey(),
  channelId: text('channel_id')
    .notNull()
    .references(() => websubSubscriptions.channelId, { onDelete: 'cascade' }),
  startedAt: at('started_at'),
  checkedAt: at('checked_at').notNull(),
  missedAt: at('missed_at'),
  nextCheckAt: at('next_check_at').notNull(),
  /** When a look at its links found nothing of ours, and only their playing spoke for it (0301). */
  leftAloneAt: at('left_alone_at'),
});

/** What we have used of YouTube's quota, by its days (0056). */
export const youtubeQuota = pgTable('youtube_quota', {
  day: date('day', { mode: 'string' }).primaryKey(),
  units: integer('units').notNull(),
  refusedAt: at('refused_at'),
});

/** The periods that the functions which delete things hold to, by their names in @sp/config (0210). */
export const retentionPeriods = pgTable('retention_periods', {
  what: text('what').primaryKey(),
  days: integer('days').notNull(),
});
