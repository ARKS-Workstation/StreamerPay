import { Agent, request } from 'node:http';

import { OVERLAY_EVENTS_PATH, OVERLAY_PATH, OVERLAY_TICKET_PATH } from '@sp/domain/overlay';
import type { EventsAnswer } from '@sp/overlay';
import { watch } from '@sp/overlay/watch';

import { ADDRESS_HEADER } from './stack';
import type { OVERLAY_TARGETS } from './targets';

export type OverlayMeasure = keyof typeof OVERLAY_TARGETS;

export interface OverlayToOpen {
  /** Where the api is. */
  api: string;
  /** The secret in the overlay's address. */
  token: string;
  /** Whose computer it runs on: the limits for one address are not the load. */
  address: string;
  /** How long something took, in milliseconds. */
  took: (what: OverlayMeasure, milliseconds: number) => void;
  /** Something came back that no overlay should get. */
  failed: (problem: string) => void;
  /** Has the news that a stream would show. */
  tell: (news: EventsAnswer) => void;
}

/** What each of our addresses is, and the answers it may give. */
const ASKED: Readonly<Record<string, { what: OverlayMeasure; fine: readonly number[] }>> = {
  [OVERLAY_PATH]: { what: 'the page', fine: [200] },
  [OVERLAY_TICKET_PATH]: { what: 'a ticket', fine: [200] },
  [OVERLAY_EVENTS_PATH]: { what: 'what is new', fine: [200, 304] },
};

/**
 * An overlay as OBS has it open, without the picture: the page is loaded, and then the very loop runs
 * that the page runs (`watch`), over a connection of its own and at its own pace. Returns what ends it.
 */
export function openOverlay({
  api,
  token,
  address,
  took,
  failed,
  tell,
}: OverlayToOpen): () => void {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const timers = new Set<NodeJS.Timeout>();
  let open = true;

  const ask = (path: string, init: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const url = new URL(path, api);
      const { what, fine } = ASKED[url.pathname] ?? { what: 'the page', fine: [] };
      const began = performance.now();
      const broken = (error: Error) => {
        if (open) failed(`${what}: ${error.message}`);
        reject(error);
      };
      const asking = request(
        url,
        {
          ...{ agent, method: init.method ?? 'GET' },
          headers: { ...(init.headers as Record<string, string>), [ADDRESS_HEADER]: address },
          ...(init.signal ? { signal: init.signal } : {}),
        },
        (answer) => {
          const parts: Buffer[] = [];
          answer.on('data', (part: Buffer) => parts.push(part));
          answer.once('error', broken);
          answer.once('end', () => {
            took(what, performance.now() - began);
            const status = answer.statusCode ?? 0;
            const body = Buffer.concat(parts);
            if (!fine.includes(status)) failed(`${what} answered ${status}: ${body.toString()}`);
            const { etag, 'retry-after': wait } = answer.headers;
            resolve(
              new Response(status === 304 ? null : body, {
                status,
                headers: { ...(etag ? { etag } : {}), ...(wait ? { 'retry-after': wait } : {}) },
              }),
            );
          });
        },
      );
      asking.once('error', broken);
      asking.end(init.body as string | undefined);
    });

  ask(OVERLAY_PATH, {}).then(
    () =>
      watch(
        {
          ask,
          later: (milliseconds, run) => {
            if (!open) return () => undefined;
            const timer = setTimeout(() => {
              timers.delete(timer);
              run();
            }, milliseconds);
            timers.add(timer);
            return () => {
              timers.delete(timer);
              clearTimeout(timer);
            };
          },
          elapsed: () => performance.now(),
          today: () => Date.now(),
          random: Math.random,
        },
        {
          ...{ token, kept: null, keep: () => undefined },
          screen: {
            arrange: () => undefined,
            tell,
            blank: () => failed('an overlay was told that its address is over'),
          },
        },
      ),
    // Said already.
    () => undefined,
  );

  return () => {
    open = false;
    for (const timer of timers) clearTimeout(timer);
    agent.destroy();
  };
}
