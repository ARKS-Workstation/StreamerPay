import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CRASH_LOG_SHOWN, crashLogReader } from './crash-log-text';
import { crashLogsStorage, type ObjectStorage } from './storage';

/** The end of a crash log as a founder reads it (M2.28), from a directory in place of the bucket. */
describe('reading a crash log (plan 6.6)', () => {
  let folder = '';
  let logs: ObjectStorage;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'crash-logs-'));
    const storage = crashLogsStorage({ APP_ENV: 'test', LOCAL_STORAGE_DIR: folder });
    if (!storage) throw new Error('no storage');
    logs = storage;
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  const read = async (name: string, body: Buffer | string) => {
    const key = `horror/${name}`;
    await logs.put(key, Buffer.from(body as string));
    return crashLogReader(logs).readEnd(key);
  };

  it('is the same text, packed or not', async () => {
    const text = 'Loading level 1\nEXCEPTION_ACCESS_VIOLATION at 0x0\n<script>alert(1)</script>';
    expect(await read('a.log', text)).toBe(text);
    expect(await read('a.log.gz', gzipSync(text))).toBe(text);
  });

  it('is nothing when there is no file, and says when a file is empty', async () => {
    expect(await crashLogReader(logs).readEnd('horror/none.log')).toBeNull();
    expect(await read('empty.log', '')).toBe('The log is empty.');
    expect(await read('empty.log.gz', gzipSync(''))).toBe('The log is empty.');
  });

  it('is the end of a long one, from the start of a line', async () => {
    const lines = Array.from({ length: 9_000 }, (_, n) => `line ${n} é`);
    const text = await read('long.log.gz', gzipSync(lines.join('\n')));
    expect(text?.length).toBeLessThanOrEqual(CRASH_LOG_SHOWN + 1);
    expect(text?.length).toBeGreaterThan(CRASH_LOG_SHOWN - 20);
    expect(text).toMatch(/^…line \d+ é\n/);
    expect(text?.endsWith('line 8999 é')).toBe(true);
  });

  it('reads what Windows writes, and drops what would confuse a screen', async () => {
    const utf16 = Buffer.from('\ufeffFehler: Grafiktreiber\r\nEnde', 'utf16le');
    expect(await read('utf16.log', utf16)).toBe('Fehler: Grafiktreiber\nEnde');
    const long = Buffer.from(`\ufeff${'Zeile äöü\n'.repeat(30_000)}Ende`, 'utf16le');
    expect(await read('utf16-long.log', long)).toMatch(/^…Zeile äöü\n[\s\S]*Zeile äöü\nEnde$/);
    // Colours of a terminal, and marks that turn a line around.
    expect(await read('marks.log', 'a\u001b[31mred\u001b[0m \u202egnp.exe\u0000 b')).not.toMatch(
      // eslint-disable-next-line no-control-regex
      /[\u0000\u001b\u202e]/,
    );
  });

  it('shows what there is of one that breaks off, and fails on one that is no log', async () => {
    const packed = gzipSync(
      Array.from({ length: 5_000 }, () => randomBytes(8).toString('hex')).join('\n'),
    );
    const half = await read('half.log.gz', packed.subarray(0, packed.length / 2));
    expect(half).toMatch(/^…?[0-9a-f\n]+\n\n\(The log could not be read any further\.\)$/);
    await expect(read('no.log.gz', 'this was never packed')).rejects.toThrow();
  });

  it('stops unpacking one that was made to fill the memory', async () => {
    const bomb = gzipSync(Buffer.alloc(80 * 1024 * 1024, 'a'));
    expect(bomb.length).toBeLessThan(100_000);
    const text = await read('bomb.log.gz', bomb);
    expect(text).toMatch(/aaaa\n\n\(The log could not be read any further\.\)$/);
    expect(text?.length).toBeLessThan(CRASH_LOG_SHOWN + 100);
  });

  it('reads 64 MB of one at most, however much there is', async () => {
    let read = 0;
    async function* endless() {
      while (read < 200) {
        read += 1;
        yield Buffer.alloc(1024 * 1024, 'b');
        await Promise.resolve();
      }
    }
    const reader = crashLogReader({
      read: () => Promise.resolve(Readable.from(endless())),
      sizeOf: () => Promise.resolve(1),
    });
    expect(await reader.readEnd('horror/endless.log')).toMatch(/could not be read any further/);
    // A few more than are used wait in the stream.
    expect(read).toBeLessThan(100);
  });
});
