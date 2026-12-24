import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import http, { type IncomingMessage } from 'node:http';
import net, { type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

import { pageRefresh, refreshTarget } from './page-refresh';
import { isPublicAddress } from './public-address';

/**
 * Follows a link that a stranger wrote, to see whether it comes out on our site and with which code
 * (plan 10.2, AT-41). Whoever wrote it chooses where the worker goes and what it hears there, so:
 *
 * - Only http and https, on their own ports, and no URL with a name or password in it.
 * - Only public addresses. At every hop the host is looked up once, all that DNS says must be
 *   public, and the connection goes to an address from that very answer. DNS is not asked again,
 *   so it cannot say one thing to the check and another to the connection.
 * - At most 5 redirects, and 5 seconds and 64 KB for all of them together, counted on the wire.
 *   Nothing is unpacked.
 * - The first URL on our own site is the answer, and is not fetched.
 *
 * All that comes back of what a stranger's server said is a status code.
 */

const MAX_REDIRECTS = 5;
const MAX_MS = 5_000;
const MAX_BYTES = 64 * 1024;

const MAX_URL_LENGTH = 8 * 1024;
/** How many of a host's addresses are tried, and how long each may take. */
const MAX_ADDRESSES = 4;
const CONNECT_MS = 1_000;

const PORTS = new Map([
  ['http:', 80],
  ['https:', 443],
]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface LinkCheckSettings {
  /** The hosts that are ours, their subdomains included: `ourHosts` in `@sp/config`. */
  ourHosts: readonly string[];
  /** Every address of a host, none if it has none. Default: asks DNS. */
  resolve?: (host: string, signal: AbortSignal) => Promise<string[]>;
  /** Starts a connection to an address. Default: Node's own. */
  connect?: (address: string, port: number) => Socket;
  /** A certificate authority to trust instead of the usual ones (tests). */
  ca?: string;
}

/** Why a link is not followed: what it is, or where it goes. */
export type LinkRefusal =
  /** Not a URL, or too long for one. */
  | 'link'
  /** Neither http nor https. */
  | 'scheme'
  /** A name or password in it. */
  | 'credentials'
  /** Not the port of its scheme. */
  | 'port'
  /** An address that is not public. */
  | 'address'
  /** One redirect too many. */
  | 'redirects'
  /** 64 KB came in, and there is no end to it. */
  | 'size';

export type LinkCheck =
  /** It comes out on our site, at this URL, with this creator code if it has one. */
  | { outcome: 'ours'; url: string; code: string | null }
  /** It comes out on a page of somebody else's. */
  | { outcome: 'elsewhere'; status: number }
  /** It leads where we do not go. */
  | { outcome: 'refused'; why: LinkRefusal }
  /** Its host has no address, gave no answer to go by, or not in time. A later try may do better. */
  | { outcome: 'unreachable'; why: 'dns' | 'answer' | 'timeout' };

/** Follows one link. Rejects only when the caller's signal ends it, or for a mistake of ours. */
export type LinkChecker = (
  link: string,
  options?: { signal?: AbortSignal | undefined },
) => Promise<LinkCheck>;

// ---------------------------------------------------------------------------------------------
// The URL
// ---------------------------------------------------------------------------------------------

/** A URL as a browser reads it, so that 0x7f.1 is 127.0.0.1 here too; null when it cannot. */
const readUrl = (link: string, base?: URL): URL | null =>
  link.length <= MAX_URL_LENGTH && URL.canParse(link, base?.href) ? new URL(link, base) : null;

/** The host, without the brackets that a URL puts around an IPv6 address. */
const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');

/** The code a link of ours applies (plan 6.2), in capitals; null when it has none, or two. */
function codeIn(url: URL): string | null {
  const [code = '', ...more] = url.searchParams.getAll('code');
  const written = code.trim();
  return more.length === 0 && /^[A-Za-z0-9_]{3,20}$/.test(written) ? written.toUpperCase() : null;
}

// ---------------------------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------------------------

/**
 * Asks DNS for both kinds of address. Not `dns.lookup`: that reads this machine's hosts file too,
 * and cannot be stopped when the time is up.
 */
async function askDns(host: string, signal: AbortSignal): Promise<string[]> {
  const resolver = new Resolver({ timeout: 1_000, tries: 2 });
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel);
  try {
    // Most hosts have only one kind; asking for the other is then an error.
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : []));
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const dial = (address: string, port: number): Socket => net.connect({ host: address, port });

/** What may still come in, over all the connections of a check. */
interface Budget {
  bytes: number;
}

/**
 * A connection that lets in what the budget has left, and then ends. TLS goes on top of this and
 * not on the socket itself, so that what it says for itself counts too: a server can send tickets
 * for a next visit without end, and nobody above TLS would notice.
 */
function metered(socket: Socket, budget: Budget): Duplex {
  const line = new Duplex({
    allowHalfOpen: false,
    read: () => void socket.resume(),
    write: (chunk: Buffer, _encoding, done) => void socket.write(chunk, done),
    final: (done) => void socket.end(done),
    destroy: (error, done) => {
      socket.destroy();
      done(error);
    },
  });
  socket
    .on('data', (chunk: Buffer) => {
      const some = chunk.subarray(0, budget.bytes);
      budget.bytes -= some.length;
      if (!line.push(some)) socket.pause();
      if (budget.bytes === 0) socket.destroy();
    })
    .on('error', (error) => line.destroy(error))
    .on('end', () => line.push(null))
    .on('close', () => line.push(null));
  // Whoever uses the line hears of an error. One that comes too late for that must not go uncaught.
  return line.on('error', () => undefined);
}

/** Whether this ended a connection: all that does has a code. A mistake of ours has none. */
const isConnectionError = (error: unknown): error is Error & { code: unknown } =>
  error instanceof Error && 'code' in error;

/** Waits until a socket is ready. It may still fail later, and whoever uses it then will know. */
async function ready(socket: Socket, event: string, signal: AbortSignal): Promise<void> {
  socket.on('error', () => undefined);
  await once(socket, event, { signal });
}

/** Asks for the certificate of the host in the URL, whichever address the connection goes to. */
function secure(socket: Duplex, url: URL, ca: string | undefined): Socket {
  const host = hostOf(url).replace(/\.$/, '');
  return tls.connect({
    socket,
    host,
    ...(net.isIP(host) ? {} : { servername: host }),
    ALPNProtocols: ['http/1.1'],
    rejectUnauthorized: true,
    ca,
  });
}

// ---------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------

/**
 * Asks for a URL over a connection that is already there: Node looks nothing up for it. Null when
 * the connection closes without an answer.
 */
function request(socket: Duplex, url: URL): Promise<IncomingMessage | null> {
  return new Promise((resolve, reject) => {
    http
      .request({
        createConnection: () => socket,
        path: `${url.pathname}${url.search}`,
        setHost: false,
        headers: {
          Host: url.host,
          'User-Agent': 'Mozilla/5.0 (compatible; LinkCheck/1.0)',
          Accept: 'text/html,*/*;q=0.5',
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
      })
      .on('response', resolve)
      .on('error', reject)
      // Not always with an error: not after a 101, which would hand the connection over.
      .on('close', () => resolve(null))
      .end();
  });
}

/** Node reads headers as Latin-1. Links in them are written in UTF-8. */
const asUtf8 = (header: string): string => Buffer.from(header, 'latin1').toString('utf8');

/** As much of a page as the budget lets in. */
async function readPage(response: IncomingMessage, budget: Budget): Promise<string> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of response) chunks.push(chunk as Buffer);
  } catch (error) {
    if (budget.bytes > 0) throw error;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Where an answer sends a browser on to; null when it is a page to stay on. */
async function nextOf(response: IncomingMessage, budget: Budget): Promise<string | null> {
  const { statusCode: status = 0, headers } = response;
  if (REDIRECTS.has(status)) return headers.location ? asUtf8(headers.location) : null;
  if (status < 200 || status > 299) return null;
  const refresh = headers.refresh ? refreshTarget(asUtf8(String(headers.refresh))) : null;
  if (refresh) return refresh;
  const type = headers['content-type'] ?? '';
  // We ask for pages unpacked. One that comes packed all the same says nothing as it is, and is
  // never unpacked: 64 KB can hold gigabytes.
  const isPage = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(type);
  return isPage ? pageRefresh(await readPage(response, budget)) : null;
}

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

export function linkChecker({
  ourHosts,
  resolve = askDns,
  connect = dial,
  ca,
}: LinkCheckSettings): LinkChecker {
  const isOurs = ({ host: written }: URL) => {
    // A full domain name may end in a dot.
    const host = written.replace(/\.(?=:|$)/, '');
    return ourHosts.some((ours) => host === ours || host.endsWith(`.${ours}`));
  };

  /** One hop, to an address that was checked: where it leads on to, or how the check ends here. */
  const visit = async (
    url: URL,
    addresses: readonly string[],
    budget: Budget,
    signal: AbortSignal,
  ): Promise<{ next: string } | LinkCheck> => {
    const port = PORTS.get(url.protocol) ?? 0;
    const open: Duplex[] = [];
    const hangUp = () => open.forEach((connection) => connection.destroy());
    signal.addEventListener('abort', hangUp);
    try {
      let socket: Socket | null = null;
      for (const address of addresses.slice(0, MAX_ADDRESSES)) {
        const trying = connect(address, port);
        open.push(trying);
        const soon = AbortSignal.any([signal, AbortSignal.timeout(CONNECT_MS)]);
        try {
          await ready(trying, 'connect', soon);
          socket = trying;
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (!isConnectionError(error)) throw error;
          trying.destroy();
        }
      }
      if (!socket) return { outcome: 'unreachable', why: 'answer' };
      let line = metered(socket, budget);
      open.push(line);
      if (url.protocol === 'https:') {
        const safe = secure(line, url, ca);
        open.push(safe);
        await ready(safe, 'secureConnect', signal);
        line = safe;
      }
      const response = await request(line, url);
      const status = response?.statusCode ?? 0;
      // No page, broken or too busy: that says nothing of where the link leads.
      if (!response || status < 200 || status >= 500 || status === 429 || status === 408) {
        return { outcome: 'unreachable', why: 'answer' };
      }
      const next = await nextOf(response, budget);
      return next === null ? { outcome: 'elsewhere', status } : { next };
    } catch (error) {
      signal.throwIfAborted();
      if (!isConnectionError(error)) throw error;
      // Node takes 16 KB of headers and no more.
      return budget.bytes === 0 || error.code === 'HPE_HEADER_OVERFLOW'
        ? { outcome: 'refused', why: 'size' }
        : { outcome: 'unreachable', why: 'answer' };
    } finally {
      signal.removeEventListener('abort', hangUp);
      hangUp();
    }
  };

  const follow = async (link: string, signal: AbortSignal): Promise<LinkCheck> => {
    const budget: Budget = { bytes: MAX_BYTES };
    let url = readUrl(link);
    for (let redirects = 0; ; redirects += 1) {
      if (!url) return { outcome: 'refused', why: 'link' };
      if (!PORTS.has(url.protocol)) return { outcome: 'refused', why: 'scheme' };
      if (url.username || url.password) return { outcome: 'refused', why: 'credentials' };
      if (isOurs(url)) return { outcome: 'ours', url: url.href, code: codeIn(url) };
      // A URL names its port only when that is not the one its scheme has.
      if (url.port) return { outcome: 'refused', why: 'port' };
      if (budget.bytes === 0) return { outcome: 'refused', why: 'size' };

      const host = hostOf(url);
      const addresses = net.isIP(host) ? [host] : await resolve(host, signal);
      signal.throwIfAborted();
      if (addresses.length === 0) return { outcome: 'unreachable', why: 'dns' };
      if (!addresses.every(isPublicAddress)) return { outcome: 'refused', why: 'address' };

      const answer = await visit(url, addresses, budget, signal);
      if ('outcome' in answer) return answer;
      if (redirects === MAX_REDIRECTS) return { outcome: 'refused', why: 'redirects' };
      url = readUrl(answer.next, url);
    }
  };

  return async (link, { signal } = {}) => {
    const deadline = AbortSignal.timeout(MAX_MS);
    try {
      return await follow(link, signal ? AbortSignal.any([signal, deadline]) : deadline);
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) return { outcome: 'unreachable', why: 'timeout' };
      throw error;
    }
  };
}
