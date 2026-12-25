/**
 * The UI checks' server (design 12.7). It makes a throwaway database, migrates it, adds the app
 * login a deploy uses (a member of `sp_app` that runs as `sp_app`, docs/db.md), seeds a founder
 * and creators with their codes, then runs `next dev` on that database, or with
 * `E2E_SERVER=production` the build that `next build` made. The checks read the admin
 * URL and the seeded IDs from a state file, to change what a test needs (the status banner) and to
 * sign in. Creators sign in with Twitch and Google, and prove their YouTube channel, against local
 * stand-ins (`e2e/support/mock-*.ts`).
 *
 * The database server is `E2E_PG_ADMIN_URL` when set (CI's postgres service, through its admin
 * login), otherwise a throwaway PostgreSQL 16 cluster. Everything is removed on SIGTERM or SIGINT
 * and when the dev server exits.
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { issueConsoleInvite, migrate, unsubscribeAddress } from '@sp/db';
import {
  leadToken,
  loadKeyrings,
  normalizeEmail,
  publicSigningKey,
  signingKeyId,
  unsubscribeToken,
} from '@sp/domain';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { startThrowawayCluster } from '@sp/testing/cluster';
import postgres from 'postgres';

import { HORROR_MEDIA, startMockAssets } from '../e2e/support/mock-assets';
import { MOCK_CLAUDE_KEY, startMockClaude } from '../e2e/support/mock-claude';
import { MOCK_GOOGLE_CLIENT, startMockGoogle } from '../e2e/support/mock-google';
import { MOCK_TURNSTILE, startMockTurnstile } from '../e2e/support/mock-turnstile';
import { MOCK_TWITCH_CLIENT, startMockTwitch } from '../e2e/support/mock-twitch';
import { MOCK_YOUTUBE_KEY, startMockYouTube } from '../e2e/support/mock-youtube';
import {
  E2E_IP_HEADER,
  E2E_LOGIN,
  e2eStatePath,
  JOIN_LEADS,
  UNSUBSCRIBE_ADDRESSES,
  type E2eState,
  type JoinLead,
  type UnsubscribeAddress,
} from '../e2e/support/state';
import { seedStoreCreators } from '../e2e/support/store-creators';
import { creatorTermsVersion } from '../lib/creator-terms';

const port = Number(process.env.PORT ?? 3100);
const built = process.env.E2E_SERVER === 'production';
const statePath = e2eStatePath(port);
// Twitch's and Google's stand-ins (M1a.24, M1a.25): the dev server signs creators in with them.
const twitch = await startMockTwitch(port + 50);
const google = await startMockGoogle(port + 51);
// The YouTube Data API's (M1a.26): the channel check looks channels up in it.
const youtube = await startMockYouTube(port + 52);
// The `assets` bucket's stand-in (M1a.29a): the horror game's pictures and trailer.
const assets = await startMockAssets(port + 53);
// Cloudflare Turnstile's (M1a.31): the bot check on the notify-me form.
const turnstile = await startMockTurnstile(port + 54);
// Stripe's (M2.2): with its key the store takes payments, on the stand-in's own page.
const stripe = new StripeStandIn();
const stripeOrigin = await stripe.listen(port + 55);
// The Claude API's (M2.29), which answers the assistant on the help pages.
const claude = await startMockClaude(port + 56);
// The release keys of this run (M3a.15), made up here: the console's page checks what they signed.
const releaseKeys = { current: releaseKey(), former: releaseKey() };

function releaseKey() {
  return generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey;
}

function withDatabase(url: string, database: string, login?: { user: string; password: string }) {
  const next = new URL(url);
  next.pathname = `/${database}`;
  if (login) {
    next.username = login.user;
    next.password = login.password;
  }
  return next.toString();
}

const external = process.env.E2E_PG_ADMIN_URL || undefined;
const cluster = external ? undefined : await startThrowawayCluster();
const serverAdminUrl = external ?? cluster?.adminUrl ?? '';
const database = `sp_e2e_${randomUUID().replaceAll('-', '')}`;
let created = false;

async function cleanUp(): Promise<void> {
  await rm(statePath, { force: true });
  twitch.server.close();
  google.server.close();
  youtube.server.close();
  assets.server.close();
  turnstile.server.close();
  claude.server.close();
  await stripe.close();
  if (cluster) {
    await cluster.stop();
    return;
  }
  if (!created) return;
  const admin = postgres(serverAdminUrl, { max: 1, onnotice: () => undefined });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

/** Makes, migrates and seeds the database; returns the dev server's database URL. */
async function prepare(): Promise<string> {
  const adminUrl = withDatabase(serverAdminUrl, database);
  const server = postgres(serverAdminUrl, { max: 1, onnotice: () => undefined });
  try {
    await server.unsafe(`CREATE DATABASE "${database}" TEMPLATE template0`);
    created = true;
  } finally {
    await server.end();
  }
  await migrate(adminUrl);

  const sql = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  let state: E2eState;
  try {
    // The login is cluster-wide: a second run against the same server finds it there.
    await sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${E2E_LOGIN.user}') THEN
          CREATE ROLE ${E2E_LOGIN.user} LOGIN PASSWORD '${E2E_LOGIN.password}' IN ROLE sp_app;
        END IF;
      END $$;
      ALTER ROLE ${E2E_LOGIN.user} SET role = 'sp_app';
    `);
    const founder = await issueConsoleInvite(sql, { email: 'owner@example.test', now: new Date() });
    const { maya } = await seedStoreCreators(sql, {
      terms: creatorTermsVersion(),
      pictures: assets.origin,
    });
    for (const media of HORROR_MEDIA) {
      await sql`
        INSERT INTO game_media ${sql({ ...media, game_id: sql`(SELECT id FROM games WHERE slug = 'horror')` as never })}
      `;
    }
    await unsubscribeAddress(sql, UNSUBSCRIBE_ADDRESSES.unsubscribed, {
      source: 'e2e_seed',
      now: new Date(),
    });
    await sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${normalizeEmail(UNSUBSCRIBE_ADDRESSES.bounced)}, 'bounce', 'e2e_seed')
    `;
    // Links as an email would carry them, made with the key the dev server reads.
    const { sealing } = loadKeyrings();
    const unsubscribeTokens = Object.fromEntries(
      Object.entries(UNSUBSCRIBE_ADDRESSES).map(([name, email]) => [
        name,
        unsubscribeToken(sealing, email),
      ]),
    ) as Record<UnsubscribeAddress, string>;
    // Leads with E1 sent, and the `/join` link its button carries (plan 11.2).
    const joinLinks: Partial<E2eState['joinLinks']> = {};
    for (const [name, email] of Object.entries(JOIN_LEADS) as [JoinLead, string][]) {
      const [lead] = await sql<{ id: string }[]>`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
        VALUES (${email}, ${email}, gen_random_uuid(), true, 'in_sequence') RETURNING id
      `;
      const leadId = lead?.id ?? '';
      const [message] = await sql<{ id: string }[]>`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                              idempotency_key, sent_at)
        VALUES (${email}, ${leadId}, 'sequence', 1, 'lead.e1', ${`sequence:${leadId}:1`}, now())
        RETURNING id
      `;
      joinLinks[name] = {
        leadId,
        token: leadToken(sealing, { leadId, messageId: message?.id ?? '' }),
      };
    }
    state = {
      adminUrl,
      founderUserId: founder.userId,
      creatorUserId: maya.userId,
      unsubscribeTokens,
      joinLinks: joinLinks as E2eState['joinLinks'],
      sealingKeys: process.env.SEALING_KEYS ?? '',
      twitchOrigin: twitch.origin,
      googleOrigin: google.origin,
      youtubeOrigin: youtube.origin,
      assetsOrigin: assets.origin,
      turnstileOrigin: turnstile.origin,
      stripeOrigin,
      releaseKeys: {
        current: releaseKeys.current.export({ type: 'pkcs8', format: 'pem' }).toString(),
        former: releaseKeys.former.export({ type: 'pkcs8', format: 'pem' }).toString(),
      },
    };
  } finally {
    await sql.end();
  }
  await writeFile(statePath, JSON.stringify(state), { mode: 0o600 });
  return withDatabase(serverAdminUrl, database, E2E_LOGIN);
}

let databaseUrl: string;
try {
  databaseUrl = await prepare();
} catch (error) {
  await cleanUp();
  throw error;
}

const next = spawn(
  process.execPath,
  [
    createRequire(import.meta.url).resolve('next/dist/bin/next'),
    built ? 'start' : 'dev',
    '-p',
    String(port),
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: built ? 'production' : 'development',
      DATABASE_URL: databaseUrl,
      TWITCH_CLIENT_ID: MOCK_TWITCH_CLIENT.id,
      TWITCH_CLIENT_SECRET: MOCK_TWITCH_CLIENT.secret,
      TWITCH_ID_ORIGIN: twitch.origin,
      TWITCH_API_ORIGIN: twitch.origin,
      IGDB_API_ORIGIN: twitch.origin,
      TWITCH_PLAYER_ORIGIN: twitch.origin,
      GOOGLE_CLIENT_ID: MOCK_GOOGLE_CLIENT.id,
      GOOGLE_CLIENT_SECRET: MOCK_GOOGLE_CLIENT.secret,
      GOOGLE_AUTH_ORIGIN: google.origin,
      GOOGLE_TOKEN_ORIGIN: google.origin,
      YOUTUBE_API_KEY: MOCK_YOUTUBE_KEY,
      YOUTUBE_API_ORIGIN: youtube.origin,
      ASSETS_ORIGIN: assets.origin,
      FOUNDER_CALL_URL: 'https://calls.example.com/founder',
      E2E_LOCAL_ASSETS: '1',
      E2E_NO_DEV_BADGE: '1',
      TURNSTILE_SITE_KEY: MOCK_TURNSTILE.siteKey,
      TURNSTILE_SECRET_KEY: MOCK_TURNSTILE.secret,
      TURNSTILE_ORIGIN: turnstile.origin,
      STRIPE_SECRET_KEY: stripe.secretKey,
      STRIPE_API_ORIGIN: stripeOrigin,
      // Whatever key this machine's own environment holds, no check asks the real one.
      ANTHROPIC_API_KEY: MOCK_CLAUDE_KEY,
      ANTHROPIC_API_ORIGIN: claude.origin,
      TRUSTED_PROXY_HEADER: E2E_IP_HEADER,
      E2E_RELEASE_KEYS: JSON.stringify({
        release: (['former', 'current'] as const).map((slot) => {
          const key = releaseKeys[slot];
          return publicSigningKey(signingKeyId('release', key), slot, key);
        }),
        licence: [],
      }),
    },
  },
);

let stopping = false;
async function stop(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await cleanUp();
  } finally {
    process.exit(code);
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    next.kill('SIGTERM');
  });
}
next.on('exit', (code) => void stop(code ?? 0));
