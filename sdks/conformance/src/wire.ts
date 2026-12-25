import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { GAME_ERRORS, type GameErrorCode, type GameOperationId } from '@sp/api-contract';

import type { ControlDesk } from './control';
import { findOperation } from './routes';
import type { World } from './world';

/**
 * The wire between a game and the server. Everything the game sends goes through here, to the mock
 * and to the real API alike. It keeps a record, and when a scenario says so, things go wrong on it.
 */
export type Fault =
  /** What stands in front of our servers answers for them: 503, and no JSON. */
  | { kind: 'down' }
  /** The connection is closed without an answer. The server never saw the request. */
  | { kind: 'unreachable' }
  /** The server did what it was asked, but its answer never arrives. */
  | { kind: 'lost_answer' }
  /** The request arrives twice. The game gets the second answer. */
  | { kind: 'repeat' }
  /** Nothing happens until `letGo`, which closes the connection. */
  | { kind: 'hold' }
  /** The game gets this answer instead of the server's, which never saw the request. */
  | { kind: 'answer'; status: number; headers?: Record<string, string>; body: CannedBody };

/** HTML as it is, or JSON, which can depend on what was sent. */
type CannedBody = string | object | Canned;
type Canned = (sent: unknown) => object;

/** What a request asks for: an operation of the contract, or one of the files. */
export type Asked = GameOperationId | 'uploadFile' | 'readFile' | 'unknown';

/** One request, and what came of it. */
export interface Exchange {
  /** By the server's clock. */
  at: Date;
  asked: Asked;
  method: string;
  path: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  /** The body as JSON; null where there is none, or it is none. */
  body: unknown;
  bytes: Buffer;
  /** What the server answered. Null if the request never got there. */
  answer: { status: number; body: unknown } | null;
  /** The contract's code for what went wrong, in that answer. */
  code: string | null;
  fault: Fault['kind'] | null;
  /** The status that the game got. Null if it got no answer. */
  got: number | null;
}

interface PlannedFault {
  fault: Fault;
  on: readonly Asked[] | null;
  left: number;
}

/** What a contract error looks like, for a fault that answers with one. */
export function refusal(code: GameErrorCode, retryAfterSeconds?: number): Fault {
  const { status, message } = GAME_ERRORS[code];
  return {
    kind: 'answer',
    status,
    ...(retryAfterSeconds ? { headers: { 'retry-after': String(retryAfterSeconds) } } : {}),
    body: { error: { code, message, requestId: 'conformance' } },
  };
}

export class Wire {
  readonly #world: World;
  readonly #held = new Set<ServerResponse>();
  #faults: PlannedFault[] = [];
  /** Everything the game has sent since `forget`, the oldest first. */
  readonly exchanges: Exchange[] = [];
  /** The first fault of the server itself. No game can be blamed for it. */
  trouble: unknown = null;
  /** How many held requests the game has given up on by itself. */
  givenUp = 0;

  constructor(world: World) {
    this.#world = world;
  }

  /**
   * From now on this goes wrong, on these requests or on all, this many times or until `mend`. What
   * was broken first counts first. Gives back a function that repairs this one again.
   */
  break(
    fault: Fault,
    { on, times = Infinity }: { on?: Asked | Asked[]; times?: number } = {},
  ): () => void {
    const planned = { fault, on: on === undefined ? null : [on].flat(), left: times };
    this.#faults.push(planned);
    return () => {
      planned.left = 0;
    };
  }

  /** Nothing goes wrong any more. */
  mend(): void {
    this.#faults = [];
    this.letGo();
  }

  /** Closes the connections of the requests that are being held. */
  letGo(): void {
    const held = [...this.#held];
    this.#held.clear();
    for (const response of held) response.destroy();
  }

  forget(): void {
    this.exchanges.length = 0;
    this.givenUp = 0;
  }

  /** Takes one request of the game. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { method = 'GET', url: path = '/' } = request;
    const { pathname, searchParams } = new URL(path, 'http://wire');
    const bytes = await readBody(request);
    const asked = askedFor(method, pathname);
    const planned = this.#faults.find(({ on, left }) => left > 0 && (!on || on.includes(asked)));
    if (planned) planned.left -= 1;
    const fault = planned?.fault ?? null;
    const exchange: Exchange = {
      at: this.#world.now,
      asked,
      method,
      path,
      headers: oneOfEach(request.headers),
      query: Object.fromEntries(searchParams),
      body: parse(bytes),
      bytes,
      answer: null,
      code: null,
      fault: fault?.kind ?? null,
      got: null,
    };
    this.exchanges.push(exchange);
    const send = (status: number, headers: Record<string, string>, body: string | Buffer) => {
      exchange.got = status;
      // As every server does. A game takes the time from here, since its device's may be wrong.
      reply(response, status, { date: this.#world.now.toUTCString(), ...headers }, body);
    };

    switch (fault?.kind) {
      case 'unreachable':
        return void response.destroy();
      case 'hold':
        this.#held.add(response);
        response.on('close', () => {
          if (this.#held.delete(response)) this.givenUp += 1;
        });
        return;
      case 'down':
        return send(503, { 'content-type': 'text/html' }, DOWN);
      case 'answer': {
        const { status, headers, body } = fault;
        const said = typeof body === 'function' ? (body as Canned)(exchange.body) : body;
        const [type, text] =
          typeof said === 'string'
            ? ['text/html', said]
            : ['application/json; charset=utf-8', JSON.stringify(said)];
        return send(status, { 'content-type': type, ...headers }, text);
      }
    }
    try {
      const { headers } = exchange;
      const reached = { method, path, headers, body: bytes };
      if (fault?.kind === 'repeat') await this.#world.answer(reached);
      const answer = await this.#world.answer(reached);
      exchange.answer = { status: answer.status, body: parse(answer.body) };
      exchange.code = codeOf(exchange.answer.body);
      if (answer.status >= 500) this.trouble ??= new Error(`the server answered ${answer.status}`);
      if (fault?.kind === 'lost_answer') return void response.destroy();
      return send(answer.status, answer.headers, fromTheFuture(exchange.answer, answer.body));
    } catch (error) {
      this.trouble ??= error;
      response.destroy();
    }
  }
}

const DOWN = '<html><body><h1>503 Service Unavailable</h1></body></html>\n';

/**
 * Puts a field into an answer that no contract knows. New ones may come at any time, and a game that
 * is out there already has to ignore them.
 */
function fromTheFuture({ status, body }: { status: number; body: unknown }, bytes: Buffer) {
  if (status !== 200 || typeof body !== 'object' || body === null) return bytes;
  return JSON.stringify({ ...body, a_field_from_a_later_version: { of: 'the contract' } });
}

export interface OpenWire {
  wire: Wire;
  /** `http://127.0.0.1:<port>`: the game's `api`. */
  url: string;
  close: () => Promise<void>;
}

/**
 * Opens a wire on this computer, and nowhere else. A port of 0 is any that is free. With a desk,
 * the game picks up its commands under `/control`. `extra` answers whatever else a caller adds.
 */
export async function openWire(
  world: World,
  {
    port = 0,
    desk,
    extra = {},
  }: {
    port?: number;
    desk?: ControlDesk;
    extra?: Record<string, (body: unknown) => Promise<object>>;
  } = {},
): Promise<OpenWire> {
  const wire = new Wire(world);
  const server = createServer((request, response) => {
    void (async () => {
      const own = extra[request.url ?? ''];
      if (desk && request.url === '/control') {
        const command = await desk.take(parse(await readBody(request)));
        reply(response, 200, JSON_ANSWER, JSON.stringify(command));
      } else if (own) {
        const answer = await own(parse(await readBody(request)));
        reply(response, 200, JSON_ANSWER, JSON.stringify(answer));
      } else {
        await wire.handle(request, response);
      }
    })().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (response.headersSent) response.destroy();
      else reply(response, 400, JSON_ANSWER, JSON.stringify({ error: message }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    wire,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      wire.letGo();
      // The last answer may still be on its way, such as the one that says the run is over.
      const patience = setTimeout(() => server.closeAllConnections(), 1000);
      await new Promise((resolve) => server.close(resolve));
      clearTimeout(patience);
    },
  };
}

const JSON_ANSWER = { 'content-type': 'application/json; charset=utf-8' };

/**
 * Every answer ends its connection. Otherwise a closed one could be an old one, on which an HTTP
 * library sends the request again by itself, and the game would never see the fault.
 */
function reply(
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string | Buffer,
): void {
  const length = String(Buffer.byteLength(body));
  response.writeHead(status, { ...headers, 'content-length': length, connection: 'close' });
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

function askedFor(method: string, pathname: string): Asked {
  const operation = findOperation(method, pathname);
  if (operation) return operation.id;
  if (pathname.startsWith('/v1/')) return 'unknown';
  return method === 'PUT' ? 'uploadFile' : method === 'GET' ? 'readFile' : 'unknown';
}

const oneOfEach = (headers: IncomingMessage['headers']): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, [value ?? ''].flat().join(', ')]),
  );

function parse(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

function codeOf(body: unknown): string | null {
  const { error } = (body ?? {}) as { error?: { code?: unknown } };
  return typeof error?.code === 'string' ? error.code : null;
}
