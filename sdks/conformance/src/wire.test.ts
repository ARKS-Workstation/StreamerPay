import { once } from 'node:events';
import { connect } from 'node:net';

import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { readTestKeys } from './cli';
import { MockWorld } from './mock-world';
import { openWire, refusal, type OpenWire } from './wire';
import type { World } from './world';

const keys = await readTestKeys();
const world = new MockWorld(keys);
let open: OpenWire;
beforeEach(async () => {
  open = await openWire(world);
  onTestFinished(() => open.close());
  await world.reset({
    ...{ kind: 'purchase', now: new Date('2027-03-01T08:00:00Z'), files: open.url },
  });
});

const INSTALL = '7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30';
const wanted = { game: 'horror', install_id: INSTALL, platform: 'windows', device_name: 'PC' };
/** Asks for a device code: something every world can do. */
const ask = (signal?: AbortSignal) =>
  fetch(`${open.url}/v1/game/device-codes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'key-1' },
    body: JSON.stringify(wanted),
    ...(signal ? { signal } : {}),
  });
/** The requests that reached the server. */
const reached = () => open.wire.exchanges.filter(({ answer }) => answer !== null);

/** A wire to a server that answers like this. */
async function server(answer: World['answer']): Promise<OpenWire> {
  const opened = await openWire({ now: new Date(0), answer } as World);
  onTestFinished(() => opened.close());
  return opened;
}

describe('the wire', () => {
  it('passes requests on, and keeps a record of them', async () => {
    const answer = await ask();
    expect(answer.status).toBe(200);
    const body = await answer.json();
    expect(open.wire.exchanges).toEqual([
      {
        at: world.now,
        asked: 'createDeviceCode',
        method: 'POST',
        path: '/v1/game/device-codes',
        headers: expect.objectContaining({ 'idempotency-key': 'key-1' }),
        query: {},
        body: wanted,
        bytes: Buffer.from(JSON.stringify(wanted)),
        answer: { status: 200, body: expect.objectContaining({ interval: 5 }) },
        code: null,
        fault: null,
        got: 200,
      },
    ]);
    // A field from a later version of the contract, which a game ignores.
    expect(body).toEqual({
      ...(open.wire.exchanges[0]?.answer?.body as object),
      a_field_from_a_later_version: { of: 'the contract' },
    });

    const refused = await fetch(`${open.url}/v1/game/horror/manifest?channel=stable`);
    expect(await refused.json()).toEqual({
      error: {
        code: 'licence_required',
        message: expect.any(String),
        requestId: expect.any(String),
      },
    });
    expect(open.wire.exchanges[1]).toMatchObject({
      ...{ asked: 'getManifest', query: { channel: 'stable' }, body: null },
      ...{ code: 'licence_required', got: 401 },
    });
    await fetch(`${open.url}/v1/elsewhere`);
    await fetch(`${open.url}/files/x`);
    await fetch(`${open.url}/files/x`, { method: 'PUT', body: 'x' });
    await fetch(`${open.url}/elsewhere`, { method: 'POST' });
    expect(open.wire.exchanges.slice(2).map(({ asked }) => asked)).toEqual([
      ...['unknown', 'readFile', 'uploadFile', 'unknown'],
    ]);
    open.wire.forget();
    expect(open.wire.exchanges).toEqual([]);
  });

  it('answers for a server that is down, which never sees the request', async () => {
    open.wire.break({ kind: 'down' });
    const answer = await ask();
    expect([answer.status, answer.headers.get('content-type')]).toEqual([503, 'text/html']);
    expect(await answer.text()).toMatch(/^<html>/);
    expect(open.wire.exchanges[0]).toMatchObject({ answer: null, fault: 'down', got: 503 });
  });

  it('closes the connection before the server sees the request, or after', async () => {
    open.wire.break({ kind: 'unreachable' }, { times: 1 });
    await expect(ask()).rejects.toThrow('fetch failed');
    expect(open.wire.exchanges[0]).toMatchObject({ answer: null, got: null });
    open.wire.break({ kind: 'lost_answer' }, { times: 1 });
    await expect(ask()).rejects.toThrow('fetch failed');
    expect(open.wire.exchanges[1]).toMatchObject({ answer: { status: 200 }, got: null });
    // The server has done it: the same request gets the answer that was lost.
    expect(await (await ask()).json()).toMatchObject(
      open.wire.exchanges[1]?.answer?.body as object,
    );
  });

  it('delivers a request twice', async () => {
    let times = 0;
    const { url, wire } = await server(async () => {
      times += 1;
      return { status: 200, headers: {}, body: Buffer.from('{}') };
    });
    wire.break({ kind: 'repeat' }, { times: 1 });
    await fetch(`${url}/v1/elsewhere`);
    await fetch(`${url}/v1/elsewhere`);
    expect([times, wire.exchanges.length]).toEqual([3, 2]);
  });

  it('holds a request until it is let go, and knows if the game gave up first', async () => {
    open.wire.break({ kind: 'hold' });
    const patient = ask().catch(() => 'closed');
    const impatient = ask(AbortSignal.timeout(50)).catch(() => 'gave up');
    expect(await impatient).toBe('gave up');
    await expect.poll(() => open.wire.givenUp).toBe(1);
    open.wire.mend();
    expect(await patient).toBe('closed');
    expect(reached()).toEqual([]);
    expect((await ask()).status).toBe(200);
    // The other one did not give up: it was let go.
    expect(open.wire.givenUp).toBe(1);
  });

  it("gives another answer in the server's place", async () => {
    open.wire.break(refusal('rate_limited', 30), { times: 1 });
    const refused = await ask();
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '30']);
    expect(await refused.json()).toMatchObject({ error: { code: 'rate_limited' } });
    open.wire.break({ kind: 'answer', status: 200, body: '<p>Hello</p>' }, { times: 1 });
    const page = await ask();
    expect(page.headers.get('content-type')).toBe('text/html');
    expect(await page.text()).toBe('<p>Hello</p>');
    open.wire.break({ kind: 'answer', status: 200, body: (sent) => ({ sent }) }, { times: 1 });
    expect(await (await ask()).json()).toEqual({ sent: wanted });
    expect(reached()).toEqual([]);
    expect(open.wire.exchanges.map(({ got }) => got)).toEqual([429, 200, 200]);
  });

  it('breaks only what it is told to, as often as it is told to, and in that order', async () => {
    const { wire } = open;
    wire.break({ kind: 'down' }, { on: 'getManifest' });
    expect((await ask()).status).toBe(200);
    wire.break(refusal('internal_error'), { on: ['readFile', 'createDeviceCode'], times: 2 });
    const mend = wire.break(refusal('rate_limited'), { on: 'createDeviceCode' });
    const got = async () => (await ask()).status;
    expect([await got(), await got(), await got()]).toEqual([500, 500, 429]);
    mend();
    expect(await got()).toBe(200);
    expect((await fetch(`${open.url}/v1/game/horror/manifest`)).status).toBe(503);
    wire.mend();
    expect((await fetch(`${open.url}/v1/game/horror/manifest`)).status).toBe(401);
  });

  it('remembers a fault of the server itself, for which no game is to blame', async () => {
    const failing = await server(() => Promise.reject(new Error('no database')));
    await expect(fetch(`${failing.url}/v1/elsewhere`)).rejects.toThrow('fetch failed');
    expect(failing.wire.trouble).toEqual(new Error('no database'));

    const broken = await server(async () => ({
      status: 500,
      headers: {},
      body: Buffer.from('{}'),
    }));
    expect((await fetch(`${broken.url}/v1/elsewhere`)).status).toBe(500);
    expect(broken.wire.trouble).toEqual(new Error('the server answered 500'));
    // One that a scenario asked for is none.
    open.wire.break(refusal('internal_error'));
    await ask();
    expect(open.wire.trouble).toBeNull();
  });

  it('ends each connection with its answer, so no HTTP library sends a request again', async () => {
    const answer = await ask();
    expect(answer.headers.get('connection')).toBe('close');
  });

  it('listens on this computer only', async () => {
    const { hostname, port } = new URL(open.url);
    expect(hostname).toBe('127.0.0.1');
    const socket = connect({ host: '127.0.0.1', port: Number(port) });
    await once(socket, 'connect');
    expect(socket.remoteAddress).toBe('127.0.0.1');
    socket.destroy();
  });

  it('says so when its port is taken', async () => {
    const port = Number(new URL(open.url).port);
    await expect(openWire(world, { port })).rejects.toThrow(/EADDRINUSE/);
  });
});
