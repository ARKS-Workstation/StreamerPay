import type { Platform } from '@sp/api-contract';
import { readOpaqueToken } from '@sp/domain';
import {
  readRegisteredRelease,
  readReleaseListing,
  type ReleaseListing,
  type ReleaseRegistration,
} from '@sp/domain/game';

import { CommandError } from './keys';
import type { Terminal } from './terminal';

/**
 * What the tool asks of the console (plan 8.4). It signs in with a release token, which a founder
 * makes in the console and types here. The token is good for these two requests and for a few hours.
 */
export interface ReleaseConsole {
  /** The releases of a game on a platform, of every channel. */
  list(game: string, platform: Platform): Promise<ReleaseListing>;
  /** Registers a signed release. False if another one took its sequence first. */
  register(release: ReleaseRegistration): Promise<boolean>;
}

export interface ConsoleOptions {
  /** PUBLIC_ORIGIN: the site whose console it is. */
  origin: string;
  terminal: Terminal;
  pause: (ms: number) => Promise<void>;
  /** Aborted when the person at the keyboard stops the command. */
  stop?: AbortSignal | undefined;
}

interface Answer {
  status: number;
  json: unknown;
}

const ANSWER_MS = 30_000;
/** The waits before asking again when no answer came. Asking twice does no harm. */
const WAITS_MS = [2_000, 5_000, 15_000, 30_000];
const TOKEN_TRIES = 3;

export function releaseConsole({ origin, terminal, pause, stop }: ConsoleOptions): ReleaseConsole {
  let token: string | null = null;

  async function askToken(): Promise<string> {
    for (let tried = 0; tried < TOKEN_TRIES; tried += 1) {
      const typed = (await terminal.askHidden('Release token: ')).trim();
      // Looked at here first: a passphrase typed in the wrong place must not leave this computer.
      if (readOpaqueToken('release_token', typed)) return typed;
      terminal.say('That is not a release token. It starts with sprt_.\n');
    }
    throw new CommandError(`Make a release token at ${origin}/console/account, and try again.`);
  }

  /** One request, until it is answered. */
  async function send(url: URL, init: RequestInit): Promise<Answer> {
    for (let tried = 0; ; tried += 1) {
      let problem: string;
      try {
        const signals = [AbortSignal.timeout(ANSWER_MS), ...(stop ? [stop] : [])];
        const response = await fetch(url, {
          ...init,
          // The token goes to this site and to no other it may point at.
          redirect: 'manual',
          signal: AbortSignal.any(signals),
        });
        const text = await response.text();
        if (response.status < 500) return { status: response.status, json: parseJson(text) };
        problem = `it answered ${response.status}`;
      } catch (error) {
        stop?.throwIfAborted();
        problem = reasonOf(error);
      }
      const wait = WAITS_MS[tried];
      if (wait === undefined) throw new CommandError(`Could not reach ${origin}: ${problem}.`);
      await pause(wait);
    }
  }

  /** A request with the token, which is asked for again once it has ended. */
  async function ask(url: URL, body?: unknown): Promise<Answer> {
    for (;;) {
      token ??= await askToken();
      const answer = await send(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          // The console takes a change only from its own origin (CSRF), and this is its own tool.
          Origin: origin,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (answer.status !== 401) return answer;
      token = null;
      terminal.say(`${refusal(answer).message}\n`);
    }
  }

  return {
    async list(game, platform) {
      const url = new URL('/console/api/releases', origin);
      url.searchParams.set('game', game);
      url.searchParams.set('platform', platform);
      const answer = await ask(url);
      const listing = answer.status === 200 ? readReleaseListing(answer.json) : null;
      if (!listing) throw refused(origin, answer);
      return listing;
    },
    async register(release) {
      const answer = await ask(new URL('/console/api/releases', origin), release);
      if (refusal(answer).code === 'sequence_taken') return false;
      const done = answer.status === 200 || answer.status === 201;
      if (!done || !readRegisteredRelease(answer.json)) throw refused(origin, answer);
      return true;
    },
  };
}

/** What the console says when it refuses, in the one error shape of the site. */
function refusal({ json }: Answer): { code?: string; message?: string; requestId?: string } {
  const error = isRecord(json) && isRecord(json.error) ? json.error : {};
  const text = (value: unknown) => (typeof value === 'string' && value ? { value } : null);
  const [code, message, requestId] = [text(error.code), text(error.message), text(error.requestId)];
  return {
    ...(code ? { code: code.value } : {}),
    ...(message ? { message: message.value } : {}),
    ...(requestId ? { requestId: requestId.value } : {}),
  };
}

function refused(origin: string, answer: Answer): CommandError {
  const { message, requestId } = refusal(answer);
  if (message) return new CommandError(requestId ? `${message} (request ${requestId})` : message);
  if (answer.status >= 300 && answer.status < 400) {
    return new CommandError(
      `${origin} sends its visitors to another address. Set PUBLIC_ORIGIN to that one.`,
    );
  }
  return new CommandError(
    `${origin} gave an answer (${answer.status}) that this tool does not understand. Is this the ` +
      'site, and is your copy of the repository up to date?',
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Why a request got no answer: what the system calls it, such as ECONNREFUSED. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return 'no answer';
  if (error.name === 'TimeoutError') return 'no answer in time';
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : error.message;
}
