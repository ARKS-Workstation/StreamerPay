import { OVERLAY_EVENTS_PATH, OVERLAY_TICKET_PATH } from '@sp/domain/overlay';

import type { EventsAnswer, Layout, TicketAnswer, TicketRequest } from '../contract';

/** What the page needs from the browser. A test brings its own. */
export interface Around {
  /** Asks the api. Rejects when it cannot be reached. */
  ask(path: string, init: RequestInit): Promise<Response>;
  /** Runs something later, unless what it returns is called first. */
  later(milliseconds: number, run: () => void): () => void;
  /** Milliseconds on a clock that nobody sets, unlike the computer's own. */
  elapsed(): number;
  /** Milliseconds on the computer's own clock, which goes on while it sleeps. */
  today(): number;
  /** 0 to 1. */
  random(): number;
}

/** Our answer to a request, or why there is none. */
export type Heard<T> =
  | { answer: T }
  /** What it showed is good for nothing any more. */
  | { refused: true }
  /** No answer this time; `after` is how many seconds the server asked it to wait, if it did. */
  | { silent: true; after: number };

/** The longest a request may take, in seconds: a computer that slept leaves one open for ever. */
const PATIENCE = 15;

/**
 * Asks, and says what became of it. Only our own 401 is a refusal. Anything else that is not an
 * answer, such as a page from a proxy while the api starts again, is silence, and the page asks
 * once more later.
 */
export async function hear<T>(
  { ask, later }: Around,
  path: string,
  init: RequestInit,
  read: (response: Response) => Promise<T>,
): Promise<Heard<T>> {
  const patience = new AbortController();
  const answered = later(PATIENCE * 1000, () => patience.abort());
  let after = 0;
  try {
    const response = await ask(path, {
      ...init,
      ...{ cache: 'no-store', credentials: 'omit', signal: patience.signal },
    });
    if (response.ok || response.status === 304) return { answer: await read(response) };
    if (response.status === 401) return { refused: true };
    after = Number(response.headers.get('retry-after')) || 0;
  } catch {
    // Offline, cut off, or an answer that is not ours.
  } finally {
    answered();
  }
  return { silent: true, after };
}

/** What the page holds once it has shown its token. */
export interface Pass {
  ticket: string;
  /** When it goes back for a new one, on the `elapsed` clock. */
  until: number;
  layout: Layout;
}

/** Gets a ticket for the token, or for the ticket before it. */
export async function getPass(around: Around, shown: TicketRequest): Promise<Heard<Pass>> {
  return hear(
    around,
    OVERLAY_TICKET_PATH,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(shown),
    },
    async (response) => {
      const { ticket, renew_after, layout } = (await response.json()) as TicketAnswer;
      return { ticket, until: around.elapsed() + renew_after * 1000, layout };
    },
  );
}

/** How far the page has read, and the answer it has. */
export interface Read {
  /** Null until the first answer. */
  cursor: string | null;
  /** The `ETag` of the last answer. */
  tag: string | null;
}

/** Asks what is new. The answer is null when that is nothing. */
export async function getNews(
  around: Around,
  ticket: string,
  { cursor, tag }: Read,
): Promise<Heard<{ news: EventsAnswer; tag: string | null } | null>> {
  return hear(
    around,
    cursor === null ? OVERLAY_EVENTS_PATH : `${OVERLAY_EVENTS_PATH}?since=${cursor}`,
    {
      headers: {
        authorization: `Bearer ${ticket}`,
        ...(tag === null ? {} : { 'if-none-match': tag }),
      },
    },
    async (response) =>
      response.status === 304
        ? null
        : {
            news: (await response.json()) as EventsAnswer,
            tag: response.headers.get('etag'),
          },
  );
}
