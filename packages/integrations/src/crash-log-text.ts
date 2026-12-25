import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { readableText } from '@sp/domain';

import type { ObjectStorage } from './storage';

/**
 * A crash log as a founder reads it (plan 6.6, 14.1): text, whatever the game sent. A game on
 * somebody's computer wrote the file, so it is unpacked only so far, never run and never rendered.
 */

/** What is shown: the end, where a log says what went wrong. */
export const CRASH_LOG_SHOWN = 20_000;
/** What is kept while reading, in bytes: that much in any encoding, and a little for a clean cut. */
const KEPT_BYTES = 4 * CRASH_LOG_SHOWN + 1024;
/** The most a log is unpacked to. A small file can be made that would fill the memory. */
const UNPACKED_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

/** Reads the end of the logs in a bucket; `CrashLogReader` of @sp/db. */
export const crashLogReader = (logs: Pick<ObjectStorage, 'read' | 'sizeOf'>) => ({
  async readEnd(key: string): Promise<string | null> {
    if ((await logs.sizeOf(key)) === null) return null;
    const file = await logs.read(key, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    let head = Buffer.alloc(0);
    let end = Buffer.alloc(0);
    let unpacked = 0;
    const read = async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) {
        if (head.length < 2) head = Buffer.concat([head, chunk.subarray(0, 2)]).subarray(0, 2);
        end = Buffer.concat([end, chunk]).subarray(-KEPT_BYTES);
        unpacked += chunk.length;
        if (unpacked >= UNPACKED_BYTES) return;
      }
    };
    let whole = true;
    try {
      if (key.endsWith('.gz')) await pipeline(file, createGunzip(), read);
      else await pipeline(file, read);
      whole = unpacked < UNPACKED_BYTES;
    } catch (error) {
      // What could be read says more than nothing: a log may end where the game did.
      if (end.length === 0) throw error;
      whole = false;
    }
    return shown(decoded(head, end), whole);
  },
});

/** UTF-8, or UTF-16 as Windows writes it, by the mark at the start. */
function decoded(head: Buffer, end: Buffer): string {
  if (head[0] !== 0xff || head[1] !== 0xfe) return new TextDecoder('utf-8').decode(end);
  return new TextDecoder('utf-16le').decode(end.subarray(end.length % 2));
}

/** Marks that turn the letters after them around, which no log needs. */
const TURNS = /[\u202a-\u202e\u2066-\u2069]/g;

function shown(text: string, whole: boolean): string {
  const plain = readableText(text).replace(TURNS, '').trim();
  const last = plain.slice(-CRASH_LOG_SHOWN);
  const lines = last.length < plain.length ? `…${last.slice(last.indexOf('\n') + 1)}` : last;
  if (whole) return lines || 'The log is empty.';
  return `${lines}\n\n(The log could not be read any further.)`;
}
