import { ANSWER_TOPICS, REPLY_CATEGORIES, SENDER_CHECKS } from '@sp/domain';
import { sql } from 'drizzle-orm';
import {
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
import { founderQueueItems, notifySignups, streams, supportMessages, videos } from './monitoring';
import { payouts } from './payouts';
import { creators, signInCodes, users } from './people';

/** Typed views of the lead and message tables created by migrations/0009_leads_messages.sql. */

const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);

export const LEAD_STATUSES = [
  'imported',
  'in_sequence',
  'engaged',
  'signed_up',
  'unsubscribed',
  'bounced',
  'complained',
  'not_a_streamer',
] as const;

export const MESSAGE_KINDS = [
  'sequence',
  'nudge',
  'service',
  'recap',
  'launch',
  /** 0062: an answer to a lead or a creator who wrote to us. */
  'reply',
] as const;

/** 0028: a lead is sent in a wave; E1 goes on its day 0 (plan 11.2, P21). */
export const leadWaves = pgTable('lead_waves', {
  id: id(),
  startsAt: at('starts_at').notNull(),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
  /** 0029: paused by a founder (paused_by) or by itself on a bounce or complaint spike. */
  pausedAt: at('paused_at'),
  pauseReason: text('pause_reason'),
  pausedBy: uuid('paused_by').references(() => users.id),
  acknowledgedBounces: integer('acknowledged_bounces').notNull().default(0),
  acknowledgedComplaints: integer('acknowledged_complaints').notNull().default(0),
  /** Unscheduled before it started; its leads went back to waiting. */
  cancelledAt: at('cancelled_at'),
  cancelReason: text('cancel_reason'),
  cancelledBy: uuid('cancelled_by').references(() => users.id),
});

export const leads = pgTable('leads', {
  id: id(),
  email: text('email').notNull(),
  emailNormalized: text('email_normalized').notNull(),
  name: text('name'),
  formDate: date('form_date', { mode: 'string' }),
  importBatchId: uuid('import_batch_id').notNull(),
  channelUrlHint: text('channel_url_hint'),
  mxOk: boolean('mx_ok').notNull(),
  status: text('status', { enum: LEAD_STATUSES }).notNull().default('imported'),
  creatorId: uuid('creator_id').references(() => creators.id),
  /** 0028: fixed once the lead's sequence has begun. */
  waveId: uuid('wave_id').references(() => leadWaves.id),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** 0260: streamers from the form who joined and left, by a keyed hash of their simplified address. */
export const leftLeads = pgTable('left_leads', {
  id: id(),
  /** Until the worker has hashed it, within the hour. */
  address: text('address'),
  addressHash: text('address_hash'),
  keyVersion: smallint('key_version'),
  leftAt: at('left_at').notNull(),
});

export const suppressions = pgTable('suppressions', {
  /** 0067: this block of the address. One that is lifted ends; a later one is another. */
  id: uuid('id')
    .notNull()
    .unique('suppressions_id_unique')
    .default(sql`uuidv7()`),
  emailNormalized: text('email_normalized').primaryKey(),
  reason: text('reason', { enum: ['unsubscribe', 'bounce', 'complaint', 'manual'] }).notNull(),
  source: text('source').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** 0081: what an email led to, by Resend's ID for it (`messages.provider_id`). Names nobody. */
export const emailHarm = pgTable(
  'email_harm',
  {
    providerId: text('provider_id').notNull(),
    reason: text('reason', { enum: ['bounce', 'complaint'] }).notNull(),
    at: at('at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.reason] })],
);

/** 0024: the switches on the preferences page; null is the default, on. */
export const emailPreferences = pgTable('email_preferences', {
  emailNormalized: text('email_normalized').primaryKey(),
  leadMail: boolean('lead_mail'),
  nudges: boolean('nudges'),
  recaps: boolean('recaps'),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

export const messageVariants = pgTable('message_variants', {
  id: id(),
  step: text('step').notNull(),
  slot: smallint('slot').notNull(),
  subjectTemplate: text('subject_template').notNull(),
  bodyTemplate: text('body_template').notNull(),
  /** 0026: the preheader and the signing founder's first name; both required to approve. */
  preheaderTemplate: text('preheader_template'),
  signature: text('signature'),
  status: text('status', { enum: ['draft', 'approved', 'retired'] })
    .notNull()
    .default('draft'),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: at('approved_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** Why a queued message did not go (0025, 0065). */
export const MESSAGE_CANCEL_REASONS = [
  'streamer_action',
  'unsubscribed',
  'opted_out',
  'bounce',
  'complaint',
  'manual',
  'nudge_gap',
  'refused',
  'not_a_streamer',
  'refused_maybe_sent',
  'send_failed',
  'paused',
  'switched_off',
  'account_not_open',
  'maybe_sent',
  'overtaken',
] as const;
export type MessageCancelReason = (typeof MESSAGE_CANCEL_REASONS)[number];

export const messages = pgTable('messages', {
  id: id(),
  recipient: text('recipient').notNull(),
  creatorId: uuid('creator_id').references(() => creators.id),
  leadId: uuid('lead_id').references(() => leads.id),
  /** 0037: the sign-up it is about; deleting that takes it along. */
  notifySignupId: uuid('notify_signup_id').references(() => notifySignups.id, {
    onDelete: 'cascade',
  }),
  /** 0111: the order it is about; it goes to its buyer. */
  orderId: uuid('order_id').references(() => orders.id),
  /** 0170: the sign-in code it brings; deleting that takes it along. */
  signInCodeId: uuid('sign_in_code_id').references(() => signInCodes.id, { onDelete: 'cascade' }),
  payoutId: uuid('payout_id').references(() => payouts.id),
  /** 0200: the founder's answer that it carries to somebody who wrote to support. */
  supportMessageId: uuid('support_message_id').references(() => supportMessages.id, {
    onDelete: 'cascade',
  }),
  /** 0203: what it tells somebody with an account, and whom (`account_news_told`). */
  newsId: uuid('news_id'),
  newsUserId: uuid('news_user_id'),
  kind: text('kind', { enum: MESSAGE_KINDS }).notNull(),
  sequenceStep: smallint('sequence_step'),
  templateId: text('template_id').notNull(),
  variantId: uuid('variant_id').references(() => messageVariants.id),
  idempotencyKey: text('idempotency_key').notNull(),
  sentAt: at('sent_at'),
  /** Set from sent_at by a trigger for nudges (T32). */
  gateUntil: at('gate_until'),
  providerId: text('provider_id'),
  /** A queued message that did not go (0025): the streamer's action (T32) or the send pipeline. */
  cancelledAt: at('cancelled_at'),
  cancelReason: text('cancel_reason', { enum: MESSAGE_CANCEL_REASONS }),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** What somebody did after an email written from a variant (11.6, T34). */
export const MESSAGE_REACTIONS = ['replied', 'signed_in', 'unsubscribed', 'paused'] as const;

/** 0068: each reaction to an email, once; it goes with its message. */
export const messageReactions = pgTable(
  'message_reactions',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    reaction: text('reaction', { enum: MESSAGE_REACTIONS }).notNull(),
    at: at('at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.reaction] })],
);

/** 0078: the playtest that an email was about, and the end that it named to a creator. */
export const playtestMails = pgTable('playtest_mails', {
  messageId: uuid('message_id')
    .primaryKey()
    .references(() => messages.id, { onDelete: 'cascade' }),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  /** The creator's playtest copy; null in E3, which goes to a lead. */
  entitlementId: uuid('entitlement_id').references(() => entitlements.id),
  endsAt: at('ends_at'),
});

/** 0194: the game whose launch a lead's E3 was about. */
export const launchMails = pgTable('launch_mails', {
  messageId: uuid('message_id')
    .primaryKey()
    .references(() => messages.id, { onDelete: 'cascade' }),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
});

export const inboundReplies = pgTable('inbound_replies', {
  id: id(),
  sender: text('sender').notNull(),
  leadId: uuid('lead_id').references(() => leads.id),
  creatorId: uuid('creator_id').references(() => creators.id),
  /** `<source>:<its own ID there>`. */
  providerMessageId: text('provider_message_id').notNull(),
  /** Encrypted by the application before it is stored. */
  bodyEncrypted: bytea('body_encrypted').notNull(),
  bodyKeyVersion: smallint('body_key_version').notNull(),
  classification: jsonb('classification'),
  model: text('model'),
  humanLabel: text('human_label', { enum: REPLY_CATEGORIES }),
  receivedAt: at('received_at').notNull().defaultNow(),
  /** 0061: what the receiving server found about the From address. */
  senderCheck: text('sender_check', { enum: SENDER_CHECKS }).notNull().default('none'),
  /** 0062: when nothing more was due on it; the lead's sequence waits until then. */
  settledAt: at('settled_at'),
});

/** 0063: what the model may draft an answer from (11.3, P22); approved wording is fixed. */
export const answerBank = pgTable('answer_bank', {
  id: id(),
  topic: text('topic', { enum: ANSWER_TOPICS }).notNull(),
  question: text('question').notNull(),
  answer: text('answer').notNull(),
  status: text('status', { enum: ['draft', 'approved', 'retired'] })
    .notNull()
    .default('draft'),
  /** The approved answer whose place it takes. */
  replaces: uuid('replaces'),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: at('approved_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** How the model's draft of an answer came out. */
export const REPLY_DRAFT_OUTCOMES = [
  /** The job has not finished. */
  'waiting',
  'drafted',
  /** No approved answer covers the question. */
  'not_covered',
  /** The draft check refused it (11.5, AT-48). */
  'rejected',
  'refused',
  'cut_off',
  'unreadable',
  /** The founders had approved no answer yet; it is asked again once they have. */
  'no_answers',
  /** Claude could not be reached, or is not set up. */
  'unavailable',
  /** A founder had dealt with the reply by then. */
  'not_needed',
] as const;
export type ReplyDraftOutcome = (typeof REPLY_DRAFT_OUTCOMES)[number];

/** 0063: the model's draft of an answer to a question; one per reply. */
export const replyDrafts = pgTable('reply_drafts', {
  replyId: uuid('reply_id')
    .primaryKey()
    .references(() => inboundReplies.id, { onDelete: 'cascade' }),
  outcome: text('outcome', { enum: REPLY_DRAFT_OUTCOMES }).notNull().default('waiting'),
  /** Sealed by the application: it repeats what the person said. */
  bodyEncrypted: bytea('body_encrypted'),
  bodyKeyVersion: smallint('body_key_version'),
  answerIds: uuid('answer_ids')
    .array()
    .notNull()
    .default(sql`'{}'`),
  model: text('model'),
  askedAt: at('asked_at').notNull(),
  finishedAt: at('finished_at'),
});

/** 0063: the answer a founder sent, one per reply, never changed. */
export const replyAnswers = pgTable('reply_answers', {
  replyId: uuid('reply_id')
    .primaryKey()
    .references(() => inboundReplies.id, { onDelete: 'cascade' }),
  queueItemId: uuid('queue_item_id')
    .notNull()
    .references(() => founderQueueItems.id),
  messageId: uuid('message_id')
    .notNull()
    .references(() => messages.id),
  bodyEncrypted: bytea('body_encrypted').notNull(),
  bodyKeyVersion: smallint('body_key_version').notNull(),
  signature: text('signature').notNull(),
  sentBy: uuid('sent_by')
    .notNull()
    .references(() => users.id),
  createdAt: at('created_at').notNull(),
});

/** Append-only. */
export const funnelEvents = pgTable('funnel_events', {
  id: id(),
  subjectId: uuid('subject_id').notNull(),
  event: text('event').notNull(),
  occurredAt: at('occurred_at').notNull(),
  source: text('source').notNull(),
  variantId: uuid('variant_id').references(() => messageVariants.id),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** 0029: each try about to ask Resend to send a message; withdrawn when it certainly was not. */
export const messageSendAttempts = pgTable('message_send_attempts', {
  id: id(),
  messageId: uuid('message_id').notNull(),
  startedAt: at('started_at').notNull(),
  withdrawn: boolean('withdrawn').notNull().default(false),
});

/** That there is a recap of a stream or a video, and which email told of it (0153). */
export const recaps = pgTable('recaps', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  streamId: uuid('stream_id')
    .unique()
    .references(() => streams.id, { onDelete: 'cascade' }),
  videoId: uuid('video_id')
    .unique()
    .references(() => videos.id, { onDelete: 'cascade' }),
  madeAt: at('made_at').notNull(),
  /** Until when an email may still tell of it; null once that is settled. */
  mailUntil: at('mail_until'),
  messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
});
