import { getRandomValues } from 'node:crypto';

/**
 * Time-ordered UUIDs (UUIDv7, RFC 9562) for every primary key (plan section 4 conventions).
 * The first 48 bits are the Unix time in milliseconds, so IDs sort by creation time; within one
 * millisecond a 12-bit counter keeps them strictly increasing in this process.
 */

let lastMillis = -1;
let counter = 0;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** Returns a new UUIDv7 string such as `0193a1f2-3c4d-7e5f-8a6b-1c2d3e4f5a6b`. */
export function uuidv7(now: () => number = Date.now): string {
  let millis = now();
  if (millis <= lastMillis) {
    // Same millisecond (or the clock went back): keep ordering with the counter.
    millis = lastMillis;
    counter += 1;
    if (counter > 0xfff) {
      millis += 1;
      counter = 0;
    }
  } else {
    const seed = new Uint16Array(1);
    getRandomValues(seed);
    counter = (seed[0] ?? 0) & 0x3ff; // start low so the counter has room to grow
  }
  lastMillis = millis;

  const bytes = new Uint8Array(16);
  getRandomValues(bytes);
  // 48-bit big-endian timestamp.
  let t = millis;
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = t % 256;
    t = Math.floor(t / 256);
  }
  // Version 7 and the 12-bit counter in rand_a.
  bytes[6] = 0x70 | ((counter >> 8) & 0x0f);
  bytes[7] = counter & 0xff;
  // RFC 9562 variant (10xx).
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);

  const h = Array.from(bytes, (b) => HEX[b] ?? '00');
  return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`;
}

/** The creation time encoded in a UUIDv7, in Unix milliseconds. */
export function uuidv7Time(id: string): number {
  if (!isUuidv7(id)) throw new Error(`Not a UUIDv7: ${id}`);
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** The lowest UUIDv7 of a moment (Unix milliseconds): every ID made before it sorts before it. */
export function uuidv7Floor(millis: number): string {
  const time = Math.max(0, Math.floor(millis)).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000000`;
}

const UUIDV7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuidv7(id: string): boolean {
  return UUIDV7_PATTERN.test(id);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Any UUID in its usual 8-4-4-4-12 form: what Postgres takes as a `uuid` here. */
export function isUuid(id: string): boolean {
  return UUID_PATTERN.test(id);
}
