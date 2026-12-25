import { randomBytes } from 'node:crypto';

import {
  MIN_FOUNDER_PASSKEYS,
  WEBAUTHN_CHALLENGE_SECONDS,
  type ServiceEnvironment,
} from '@sp/config';
import {
  consoleRegistrationUrl,
  consumeChallenge,
  founderPasskeys,
  FounderNotFoundError,
  insertPasskey,
  LastOwnPasskeyError,
  listFounderPasskeys,
  PasskeyNotFoundError,
  revokePasskey,
  revokeUserSessions,
  signOutFounderEverywhere,
  issueRecoveryLink,
  liveFounder,
  recordPasskeyUse,
  RecoveryTargetError,
  signInPasskey,
  storeChallenge,
  listSwitches,
  setStatusBanner,
  setSwitch,
  storedBanner,
  UnknownSwitchError,
  usableLink,
  useLink,
  writeAudit,
  type Founder,
  type RateLimiter,
  type Session,
  type SessionStore,
  type UsableLink,
} from '@sp/db';
import { hashSessionToken, isSessionToken } from '@sp/domain';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import type postgres from 'postgres';
import { z } from 'zod';

import { webRateLimiter, webSessionStore, webSql } from './db';
import { webEnvironment, webPublicOrigin } from './env';
import { errorResponse, readJsonBody } from './http';
import { withRateLimit } from './rate-limit';
import { currentSession, endSession, startSession, withCookie } from './session';

/**
 * The ops console's sign-in, server side (plan 3.4 Auth, 3.9): founders register passkeys through
 * a one-time link (an invite or an owner's recovery link) or, once signed in, add another; they
 * sign in with a passkey, which starts a `passkey` session; console routes take only those.
 * WebAuthn is checked with @simplewebauthn/server against PUBLIC_ORIGIN, with user verification
 * required, and every challenge is used once.
 */

export interface ConsoleDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** PUBLIC_ORIGIN: the WebAuthn origin, and its host the relying-party ID. */
  origin: string;
  env: Pick<ServiceEnvironment, 'TRUSTED_PROXY_HEADER'>;
  clock?: () => Date;
}

/** The web app's own dependencies, created on first use. */
export function webConsoleDeps(): ConsoleDeps {
  return {
    sql: webSql(),
    sessions: webSessionStore(),
    limiter: webRateLimiter(),
    origin: webPublicOrigin(),
    env: webEnvironment(),
  };
}

const RP_NAME = 'StreamerPay';
const BODY_LIMIT = 65_536;

/** A founder's WebAuthn user handle: the 16 bytes of their account ID. */
export function userHandle(userId: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(userId.replaceAll('-', ''), 'hex'));
}

const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

const credentialFields = {
  id: base64url(1364),
  rawId: base64url(1364),
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
};

const registrationResponse = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: base64url(4096),
    attestationObject: base64url(16_384),
    authenticatorData: base64url(8192).optional(),
    transports: z.array(z.string().max(32)).max(10).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: base64url(4096).optional(),
  }),
});

/** A passkey's answer to a challenge of ours, as the browser gives it. */
export const passkeyAnswer = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: base64url(4096),
    authenticatorData: base64url(8192),
    signature: base64url(2048),
    userHandle: base64url(128).optional(),
  }),
});

const linkToken = z.string().max(128);

/**
 * Text a person types (a passkey's name, a reason): no control characters, C0 or C1, which
 * Postgres's [[:cntrl:]] checks refuse and a log line would choke on.
 */
export const plainText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (value) =>
        Array.from(value).every((char) => {
          const code = char.charCodeAt(0);
          return code > 0x1f && (code < 0x7f || code > 0x9f);
        }),
      'no control characters',
    );

/** A banner's link: a path on this site or an https URL, with no spaces or control characters. */
const bannerLink = z
  .string()
  .max(500)
  .refine(
    (value) =>
      /^\/(?!\/)\S*$/.test(value) || (/^https:\/\/\S+$/.test(value) && URL.canParse(value)),
    'a path on the site or an https URL',
  )
  .refine(
    (value) =>
      Array.from(value).every((char) => {
        const code = char.charCodeAt(0);
        return code > 0x1f && (code < 0x7f || code > 0x9f);
      }),
    'no control characters',
  );

/** What migration 0017 accepts for a credential: a 16 to 1023 byte ID and a COSE key up to 2 KB. */
const storableCredential = (id: string, publicKey: Uint8Array): boolean =>
  /^[A-Za-z0-9_-]{22,1364}$/.test(id) && publicKey.byteLength >= 16 && publicKey.byteLength <= 2048;

export async function parse<T>(
  request: Request,
  schema: z.ZodType<T>,
  /** Bytes the body may have; the default suits every form but a file upload. */
  limit: number = BODY_LIMIT,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const body = await readJsonBody(request, limit);
  if (!body.ok) return body;
  const parsed = schema.safeParse(body.value);
  if (!parsed.success) {
    return {
      ok: false,
      response: errorResponse(request, 400, 'invalid_request', 'The request is malformed.'),
    };
  }
  return { ok: true, value: parsed.data };
}

/** The challenge a WebAuthn response answers, or null for a client data blob we cannot read. */
export function answeredChallenge(clientDataJSON: string): string | null {
  try {
    const { challenge } = decodeClientDataJSON(clientDataJSON);
    return typeof challenge === 'string' ? challenge : null;
  } catch {
    return null;
  }
}

export const challengeUnusable = (request: Request) =>
  errorResponse(request, 400, 'challenge_unusable', 'This attempt timed out. Start again.');

const linkUnusable = (request: Request) =>
  errorResponse(
    request,
    410,
    'link_unusable',
    'This link has expired or was already used. Ask another owner for a new one.',
  );

const passkeyRefused = (request: Request) =>
  errorResponse(request, 401, 'passkey_refused', 'That passkey could not sign you in.');

/**
 * The signed-in founder for a console request: a passkey session whose account is still a live
 * founder. Otherwise the answer to send: 401 without a passkey session, 403 for one that is not a
 * founder's any more.
 */
export async function consoleFounder(
  request: Request,
  deps: ConsoleDeps,
): Promise<{ session: Session; founder: Founder } | Response> {
  const session = await currentSession(request.headers, deps.sessions);
  if (!session || session.method !== 'passkey') {
    return errorResponse(request, 401, 'unauthorized', 'Sign in to the console with a passkey.');
  }
  const founder = await liveFounder(deps.sql, session.userId);
  if (!founder) {
    return errorResponse(request, 403, 'forbidden', 'This account is not an owner.');
  }
  return { session, founder };
}

/** Wraps a console route handler: it runs only for a founder signed in with a passkey. */
export function withConsole<Context>(
  handler: (
    request: Request,
    context: Context,
    who: { session: Session; founder: Founder },
  ) => Response | Promise<Response>,
  deps: () => ConsoleDeps = webConsoleDeps,
) {
  return async (request: Request, context: Context): Promise<Response> => {
    const who = await consoleFounder(request, deps());
    return who instanceof Response ? who : handler(request, context, who);
  };
}

export const relyingParty = (deps: Pick<ConsoleDeps, 'origin'>) => new URL(deps.origin).hostname;

/**
 * The passkey that answered a challenge of ours, if it is a live founder's and signed for this site
 * with its owner checked; null refuses it. Record its use (`recordPasskeyUse`) with what it was for.
 */
export async function verifiedPasskey(
  deps: Pick<ConsoleDeps, 'sql' | 'origin'>,
  answer: z.infer<typeof passkeyAnswer>,
  challenge: string,
): Promise<{ id: string; userId: string; newCounter: number } | null> {
  const response = answer as AuthenticationResponseJSON;
  const passkey = await signInPasskey(deps.sql, response.id);
  if (!passkey || !(await liveFounder(deps.sql, passkey.userId))) return null;
  const handle = Buffer.from(userHandle(passkey.userId)).toString('base64url');
  if (response.response.userHandle !== undefined && response.response.userHandle !== handle) {
    return null;
  }
  try {
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: deps.origin,
      expectedRPID: relyingParty(deps),
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: passkey.signCount,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
    if (!verified) return null;
    return { id: passkey.id, userId: passkey.userId, newCounter: authenticationInfo.newCounter };
  } catch {
    return null;
  }
}

const passkeyState = (count: number) => ({
  passkeys: count,
  needsAnotherPasskey: count < MIN_FOUNDER_PASSKEYS,
});

class LinkAlreadyUsed extends Error {}
class CounterRefused extends Error {}

const isPgError = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;

/** The console's sign-in route handlers, for `app/console/api`. */
export function consoleRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  const limited = (handler: (request: Request) => Promise<Response>) => {
    return async (request: Request): Promise<Response> => {
      const deps = getDeps();
      return withRateLimit('console.passkey', handler, { limiter: deps.limiter, env: deps.env })(
        request,
        {},
      );
    };
  };
  const now = (deps: ConsoleDeps) => (deps.clock ?? (() => new Date()))();

  return {
    /** POST: options to register a passkey, through a link or for the signed-in founder. */
    registrationOptions: limited(async (request) => {
      const deps = getDeps();
      const body = await parse(request, z.object({ link: linkToken.optional() }));
      if (!body.ok) return body.response;
      const at = now(deps);

      let userId: string;
      let link: UsableLink | null = null;
      if (body.value.link !== undefined) {
        link = await usableLink(deps.sql, body.value.link, at);
        if (!link) return linkUnusable(request);
        userId = link.userId;
      } else {
        const who = await consoleFounder(request, deps);
        if (who instanceof Response) return who;
        userId = who.founder.userId;
      }
      const founder = await liveFounder(deps.sql, userId);
      if (!founder) return linkUnusable(request);
      const existing = await founderPasskeys(deps.sql, userId);

      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: relyingParty(deps),
        userName: founder.email,
        userDisplayName: founder.email,
        userID: userHandle(userId),
        challenge: randomBytes(32),
        timeout: WEBAUTHN_CHALLENGE_SECONDS * 1000,
        attestationType: 'none',
        excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      await storeChallenge(deps.sql, {
        challenge: options.challenge,
        purpose: 'registration',
        userId,
        linkTokenHash: link?.tokenHash ?? null,
        now: at,
      });
      return Response.json(options, { headers: { 'Cache-Control': 'no-store' } });
    }),

    /**
     * POST: registers the passkey. Through a link, the link is used up and the founder is signed
     * in; otherwise the signed-in founder adds another passkey.
     */
    register: limited(async (request) => {
      const deps = getDeps();
      const body = await parse(
        request,
        z.object({
          link: linkToken.optional(),
          name: plainText(64).optional(),
          response: registrationResponse,
        }),
      );
      if (!body.ok) return body.response;
      const at = now(deps);

      const challenge = answeredChallenge(body.value.response.response.clientDataJSON);
      const consumed = challenge
        ? await consumeChallenge(deps.sql, challenge, 'registration', at)
        : null;
      if (!challenge || !consumed?.userId) return challengeUnusable(request);
      const userId = consumed.userId;

      let link: UsableLink | null = null;
      if (consumed.linkTokenHash) {
        const presented = body.value.link;
        if (!isSessionToken(presented) || hashSessionToken(presented) !== consumed.linkTokenHash) {
          return linkUnusable(request);
        }
        link = await usableLink(deps.sql, presented, at);
        if (!link || link.userId !== userId) return linkUnusable(request);
      } else {
        const who = await consoleFounder(request, deps);
        if (who instanceof Response) return who;
        if (who.founder.userId !== userId) return challengeUnusable(request);
      }

      let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
      try {
        verification = await verifyRegistrationResponse({
          response: body.value.response as RegistrationResponseJSON,
          expectedChallenge: challenge,
          expectedOrigin: deps.origin,
          expectedRPID: relyingParty(deps),
          requireUserVerification: true,
        });
      } catch {
        verification = { verified: false };
      }
      if (
        !verification.verified ||
        !storableCredential(
          verification.registrationInfo.credential.id,
          verification.registrationInfo.credential.publicKey,
        )
      ) {
        return errorResponse(
          request,
          400,
          'passkey_refused',
          'That passkey could not be registered. Try again.',
        );
      }
      const info = verification.registrationInfo;

      let count = 0;
      try {
        await deps.sql.begin(async (tx) => {
          if (link && !(await useLink(tx, link.tokenHash, at))) throw new LinkAlreadyUsed();
          // A recovery replaces a lost passkey: whoever holds it may hold a session too, so every
          // session of the founder ends here (the new one starts below).
          if (link?.kind === 'recovery') await revokeUserSessions(tx, userId, at);
          count = (await founderPasskeys(tx, userId)).length + 1;
          const name = body.value.name ?? `Passkey ${count}`;
          await insertPasskey(
            tx,
            {
              id: info.credential.id,
              userId,
              publicKey: info.credential.publicKey,
              signCount: info.credential.counter,
              transports: info.credential.transports ?? [],
              deviceType: info.credentialDeviceType,
              backedUp: info.credentialBackedUp,
              name,
            },
            at,
          );
          await writeAudit(
            tx,
            {
              actor: `founder:${userId}`,
              action: 'console.passkey.register',
              entity: `founder:${userId}`,
              after: { passkey: info.credential.id, name, via: link?.kind ?? 'session' },
            },
            at,
          );
        });
      } catch (error) {
        if (error instanceof LinkAlreadyUsed) return linkUnusable(request);
        if (isPgError(error, '23505')) {
          return errorResponse(request, 409, 'conflict', 'That passkey is already registered.');
        }
        throw error;
      }

      const response = Response.json(
        { registered: true, ...passkeyState(count) },
        { status: 201, headers: { 'Cache-Control': 'no-store' } },
      );
      if (!link) return response;
      const { setCookie } = await startSession(
        request,
        { userId, method: 'passkey' },
        deps.sessions,
      );
      return withCookie(response, setCookie);
    }),

    /** POST: options to sign in with any registered passkey (a discoverable credential). */
    signInOptions: limited(async () => {
      const deps = getDeps();
      const options = await generateAuthenticationOptions({
        rpID: relyingParty(deps),
        challenge: randomBytes(32),
        timeout: WEBAUTHN_CHALLENGE_SECONDS * 1000,
        userVerification: 'required',
      });
      await storeChallenge(deps.sql, {
        challenge: options.challenge,
        purpose: 'authentication',
        now: now(deps),
      });
      return Response.json(options, { headers: { 'Cache-Control': 'no-store' } });
    }),

    /** POST: checks the passkey's signature and starts a passkey session. */
    signIn: limited(async (request) => {
      const deps = getDeps();
      const body = await parse(request, z.object({ response: passkeyAnswer }));
      if (!body.ok) return body.response;
      const at = now(deps);

      const challenge = answeredChallenge(body.value.response.response.clientDataJSON);
      const consumed = challenge
        ? await consumeChallenge(deps.sql, challenge, 'authentication', at)
        : null;
      if (!challenge || !consumed) return challengeUnusable(request);

      const passkey = await verifiedPasskey(deps, body.value.response, challenge);
      if (!passkey) return passkeyRefused(request);

      let count = 0;
      try {
        await deps.sql.begin(async (tx) => {
          if (!(await recordPasskeyUse(tx, passkey.id, passkey.newCounter, at))) {
            throw new CounterRefused();
          }
          count = (await founderPasskeys(tx, passkey.userId)).length;
          await writeAudit(
            tx,
            {
              actor: `founder:${passkey.userId}`,
              action: 'console.sign_in',
              entity: `founder:${passkey.userId}`,
              after: { passkey: passkey.id },
            },
            at,
          );
        });
      } catch (error) {
        if (error instanceof CounterRefused) return passkeyRefused(request);
        throw error;
      }

      const { setCookie } = await startSession(
        request,
        { userId: passkey.userId, method: 'passkey' },
        deps.sessions,
      );
      return withCookie(
        Response.json(
          { signedIn: true, ...passkeyState(count) },
          { headers: { 'Cache-Control': 'no-store' } },
        ),
        setCookie,
      );
    }),

    /** GET: the signed-in founder, and whether they still need a second passkey. */
    session: (request: Request) =>
      withConsole<object>(async (_request, _context, { session, founder }) => {
        const passkeys = await founderPasskeys(getDeps().sql, founder.userId);
        return Response.json(
          {
            userId: founder.userId,
            email: founder.email,
            idleExpiresAt: session.idleExpiresAt.toISOString(),
            absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
            ...passkeyState(passkeys.length),
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }, getDeps)(request, {}),

    /**
     * POST: a recovery registration link for another owner who lost their passkeys (3.9). Owners
     * only, with a reason, and audited; the link is shown once and works once, within a day.
     */
    recoveryLink: (request: Request, targetUserId: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        if (!z.uuid().safeParse(targetUserId).success) {
          return errorResponse(request, 404, 'not_found', 'No other owner has that ID.');
        }
        const body = await parse(request, z.object({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        try {
          const link = await issueRecoveryLink(deps.sql, {
            issuerId: founder.userId,
            targetUserId,
            reason: body.value.reason,
            now: now(deps),
          });
          return Response.json(
            {
              url: consoleRegistrationUrl(deps.origin, link.token),
              expiresAt: link.expiresAt.toISOString(),
            },
            { status: 201, headers: { 'Cache-Control': 'no-store' } },
          );
        } catch (error) {
          if (error instanceof RecoveryTargetError) {
            return errorResponse(request, 404, 'not_found', 'No other owner has that ID.');
          }
          throw error;
        }
      }, getDeps)(request, {}),

    /** GET: a founder's passkeys (names and dates, never keys), for revoking a lost one. */
    passkeys: (request: Request, userId: string) =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const list = z.uuid().safeParse(userId).success
          ? await listFounderPasskeys(deps.sql, userId)
          : null;
        if (!list) return errorResponse(request, 404, 'not_found', 'No owner has that ID.');
        return Response.json(
          {
            passkeys: list.map((p) => ({
              id: p.id,
              name: p.name,
              createdAt: p.createdAt.toISOString(),
              lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
            })),
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }, getDeps)(request, {}),

    /**
     * POST `{ reason }`: revokes a founder's passkey and ends every session of theirs (a lost or
     * leaked passkey, runbook). Owners only, audited. Any owner's passkey, but not your own last
     * one: another owner revokes that and sends you a recovery link.
     */
    revokePasskey: (request: Request, userId: string, passkeyId: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        if (!z.uuid().safeParse(userId).success) {
          return errorResponse(request, 404, 'not_found', 'No owner has that passkey.');
        }
        const body = await parse(request, z.object({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        try {
          const result = await revokePasskey(deps.sql, {
            actorId: founder.userId,
            userId,
            passkeyId,
            reason: body.value.reason,
            now: now(deps),
          });
          const response = Response.json(
            { revoked: true, ...result },
            { headers: { 'Cache-Control': 'no-store' } },
          );
          // Your own sessions ended with it, this one included.
          return founder.userId === userId
            ? withCookie(response, await endSession(request, deps.sessions))
            : response;
        } catch (error) {
          if (error instanceof PasskeyNotFoundError) {
            return errorResponse(request, 404, 'not_found', 'No owner has that passkey.');
          }
          if (error instanceof LastOwnPasskeyError) {
            return errorResponse(
              request,
              409,
              'last_passkey',
              'This is your last passkey. Add another first, or ask another owner to revoke it.',
            );
          }
          throw error;
        }
      }, getDeps)(request, {}),

    /**
     * POST `{ reason }`: ends every session of a founder, yourself or another owner (a leaked
     * session, runbook). Owners only, audited.
     */
    signOutEverywhere: (request: Request, userId: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        if (!z.uuid().safeParse(userId).success) {
          return errorResponse(request, 404, 'not_found', 'No owner has that ID.');
        }
        const body = await parse(request, z.object({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        try {
          const result = await signOutFounderEverywhere(deps.sql, {
            actorId: founder.userId,
            userId,
            reason: body.value.reason,
            now: now(deps),
          });
          const response = Response.json(
            { signedOut: true, ...result },
            { headers: { 'Cache-Control': 'no-store' } },
          );
          return founder.userId === userId
            ? withCookie(response, await endSession(request, deps.sessions))
            : response;
        } catch (error) {
          if (error instanceof FounderNotFoundError) {
            return errorResponse(request, 404, 'not_found', 'No owner has that ID.');
          }
          throw error;
        }
      }, getDeps)(request, {}),

    /** GET: every kill switch and the status banner, for the console (3.8, 14.2). */
    switches: (request: Request) =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const [switches, banner] = await Promise.all([
          listSwitches(deps.sql),
          storedBanner(deps.sql),
        ]);
        return Response.json(
          {
            switches: switches.map((s) => ({ ...s, changedAt: s.changedAt.toISOString() })),
            statusBanner: { ...banner, changedAt: banner.changedAt.toISOString() },
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }, getDeps)(request, {}),

    /**
     * POST `{ on, reason }`: turns a kill switch on (the feature runs) or off (paused). Owners
     * only, with a reason, audited; every service sees the change within 10 seconds.
     */
    setSwitch: (request: Request, name: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, z.object({ on: z.boolean(), reason: plainText(500) }));
        if (!body.ok) return body.response;
        try {
          const state = await setSwitch(deps.sql, name, body.value.on, {
            founderId: founder.userId,
            reason: body.value.reason,
            now: now(deps),
          });
          return Response.json(
            { name: state.name, isOn: state.isOn, changedAt: state.changedAt.toISOString() },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        } catch (error) {
          if (error instanceof UnknownSwitchError) {
            return errorResponse(request, 404, 'not_found', 'There is no switch by that name.');
          }
          throw error;
        }
      }, getDeps)(request, {}),

    /**
     * POST `{ banner: { message, level, link? } | null, reason }`: shows the site's status banner
     * in every layout, or hides it with null (the runbook's status message, 3.8). Owners only,
     * with a reason, audited.
     */
    setStatusBanner: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.object({
            banner: z
              .object({
                message: plainText(200),
                level: z.enum(['info', 'warning', 'danger']),
                link: bannerLink.nullable().optional(),
              })
              .nullable(),
            reason: plainText(500),
          }),
        );
        if (!body.ok) return body.response;
        const { banner, reason } = body.value;
        try {
          const shown = await setStatusBanner(
            deps.sql,
            banner
              ? { message: banner.message, level: banner.level, link: banner.link ?? null }
              : null,
            { founderId: founder.userId, reason, now: now(deps) },
          );
          return Response.json(
            { statusBanner: shown },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        } catch (error) {
          // Whatever the table's own checks refuse is the request's fault, not ours.
          if (isPgError(error, '23514')) {
            return errorResponse(request, 400, 'invalid_request', 'The banner is not valid.');
          }
          throw error;
        }
      }, getDeps)(request, {}),
  };
}
