import { execFileSync, spawn } from 'node:child_process';
import dns from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http, { type RequestListener } from 'node:http';
import https from 'node:https';
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import type { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { linkChecker, type LinkCheck } from './link-check';

const OUR_HOSTS = ['streamerpay.example', 'localhost:3000'];
const OURS = 'https://streamerpay.example/games/horror?code=MAYA';
const MAYA = { gameSlug: 'horror', code: 'MAYA', handle: null, tag: null };
const ours: LinkCheck = { outcome: 'ours', url: OURS, link: MAYA };

/** Addresses out on the internet, though nothing here ever goes to them. */
const PUBLIC = '93.184.215.14';
const PUBLIC_2 = '8.8.8.8';
const PUBLIC_V6 = '2606:4700:4700::1111';

/** The certificate of the https sites here, made for this run: for these names and one address. */
let certificate: { key: string; cert: string };
const dir = mkdtempSync(join(tmpdir(), 'sp-link-check-'));
const [keyFile, certFile] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];

beforeAll(() => {
  const names = 'subjectAltName=DNS:short.example,DNS:link.example,IP:1.1.1.1';
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
      .concat(['-keyout', keyFile, '-out', certFile, '-days', '2'])
      .concat(['-subj', '/CN=link check tests', '-addext', names]),
    { stdio: 'pipe' },
  );
  certificate = { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8') };
});

/**
 * A small internet on this machine: what DNS says of a host, and what answers at an address. The
 * checker gets its DNS and its connections from here, so every place it tries to go is on record,
 * and none of them is real.
 */
class SmallInternet {
  /** What DNS answers for a host, one answer after another; the last one stays. */
  readonly dns = new Map<string, string[][]>();
  /** What a URL answers. */
  readonly pages = new Map<string, RequestListener>();
  readonly lookedUp: string[] = [];
  readonly dialled: string[] = [];
  readonly asked: string[] = [];
  /** The headers of the last request. */
  headers: http.IncomingHttpHeaders = {};
  private readonly sockets: Socket[] = [];
  private readonly servers: Server[] = [];
  private readonly at = new Map<string, () => Socket>();

  static async start(): Promise<SmallInternet> {
    const internet = new SmallInternet();
    const answer =
      (scheme: string): RequestListener =>
      (request, response) => {
        const url = `${scheme}://${request.headers.host}${request.url}`;
        internet.asked.push(`${request.method} ${url}`);
        internet.headers = request.headers;
        const page = internet.pages.get(url);
        if (page) page(request, response);
        else response.writeHead(404).end();
      };
    await internet.listen('80', http.createServer(answer('http')));
    await internet.listen('443', https.createServer(certificate, answer('https')));
    return internet;
  }

  /** Puts a server at an address, or at a port of every address that has none of its own. */
  async listen(place: string, server: Server): Promise<void> {
    this.servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    this.put(place, (server.address() as AddressInfo).port);
  }

  /** Puts what listens on a port of this machine at an address. */
  put(place: string, port: number): void {
    this.at.set(place, () => net.connect({ host: '127.0.0.1', port }));
  }

  /** What answers at an address byte by byte, whatever the port. */
  raw(address: string, talk: (socket: Socket) => void): Promise<void> {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      talk(socket);
    });
    return this.listen(address, server);
  }

  /** An address that refuses connections, or where nobody ever answers the door. */
  dead(address: string, how: 'refuses' | 'silent'): void {
    this.at.set(address, () => {
      const socket = new net.Socket();
      const refused = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      if (how === 'refuses') process.nextTick(() => socket.destroy(refused));
      return socket;
    });
  }

  host(name: string, ...answers: string[][]): this {
    this.dns.set(name, answers);
    return this;
  }

  redirect(from: string, to: string, status = 302): this {
    this.pages.set(from, (_request, response) => {
      // In UTF-8, which Node wants spelled out as Latin-1.
      response.writeHead(status, { Location: Buffer.from(to).toString('latin1') }).end();
    });
    return this;
  }

  html(url: string, body: string, headers: http.OutgoingHttpHeaders = {}, status = 200): this {
    this.pages.set(url, (_request, response) => {
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
      response.end(body);
    });
    return this;
  }

  readonly resolve = async (host: string): Promise<string[]> => {
    this.lookedUp.push(host);
    const answers = this.dns.get(host) ?? [[]];
    return (answers.length > 1 ? answers.shift() : answers[0]) ?? [];
  };

  readonly connect = (address: string, port: number): Socket => {
    this.dialled.push(net.isIPv6(address) ? `[${address}]:${port}` : `${address}:${port}`);
    const dial = this.at.get(address) ?? this.at.get(String(port));
    if (!dial) throw new Error(`nothing is at ${address}:${port}`);
    const socket = dial();
    this.sockets.push(socket);
    return socket;
  };

  /** Follows a link. However that ends, no connection stays open. */
  async check(link: string, options: Parameters<ReturnType<typeof linkChecker>>[1] = {}) {
    const { resolve, connect } = this;
    const follow = linkChecker({ ourHosts: OUR_HOSTS, resolve, connect, ca: certificate.cert });
    try {
      return await follow(link, options);
    } finally {
      expect(this.sockets.filter((socket) => !socket.destroyed)).toEqual([]);
    }
  }

  /** How much came in over all connections. */
  get bytesRead(): number {
    return this.sockets.reduce((sum, socket) => sum + socket.bytesRead, 0);
  }

  stop(): void {
    for (const server of this.servers) {
      server.close();
      if (server instanceof http.Server) server.closeAllConnections();
    }
  }
}

const running: SmallInternet[] = [];

/** A small internet with two sites at public addresses. */
async function internet(): Promise<SmallInternet> {
  const one = await SmallInternet.start();
  running.push(one);
  return one.host('short.example', [PUBLIC]).host('link.example', [PUBLIC_2]);
}

afterAll(() => {
  running.forEach((one) => one.stop());
  rmSync(dir, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('where a link comes out (plan 10.2)', () => {
  it('stops at the first URL on our site, which is not fetched', async () => {
    const net = await internet();
    expect(await net.check(OURS)).toEqual(ours);
    for (const [link, url] of [
      ['  https://STREAMERPAY.example:443/games ', 'https://streamerpay.example/games'],
      ['http://streamerpay.example', 'http://streamerpay.example/'],
      ['https://www.streamerpay.example/', 'https://www.streamerpay.example/'],
      // A full domain name ends in a dot.
      ['https://streamerpay.example./', 'https://streamerpay.example./'],
      ['http://localhost:3000/games', 'http://localhost:3000/games'],
    ] as const) {
      expect(await net.check(link), link).toEqual({ outcome: 'ours', url, link: null });
    }
    expect([net.lookedUp, net.dialled]).toEqual([[], []]);
  });

  it('is not taken in by a host that only looks like ours', async () => {
    const net = await internet();
    for (const host of [
      'streamerpay.example.evil.test',
      'evilstreamerpay.example',
      'example',
      'streamerpay.example..',
      'xn--treamerpay-9xh.example',
    ]) {
      const link = `https://${host}/games/horror?code=MAYA`;
      expect(await net.check(link), host).toEqual({ outcome: 'unreachable', why: 'dns' });
    }
    // Our host on another port is not our site, and neither is one that has it as a user name.
    expect(await net.check('https://streamerpay.example:8443/?code=MAYA')).toEqual({
      outcome: 'refused',
      why: 'port',
    });
    expect(await net.check('https://streamerpay.example@short.example/?code=MAYA')).toEqual({
      outcome: 'refused',
      why: 'credentials',
    });
    expect(net.dialled).toEqual([]);
  });

  it.each([
    ['/games/horror?code=maya&s=video-12', { ...MAYA, tag: 'video-12' }],
    ['/c/maya', { ...MAYA, gameSlug: null, code: null, handle: 'maya' }],
    // Neither applies a code when somebody opens it (`readStreamerLink`).
    ['/games/horror?code=MAYA&code=ALEX', null],
    ['/?code=MAYA', null],
  ])('says for whom %s is', async (path, link) => {
    const net = await internet();
    const url = `https://streamerpay.example${path}`;
    expect(await net.check(url)).toEqual({ outcome: 'ours', url, link });
  });

  it('follows redirects of every kind, relative and between http and https', async () => {
    const net = await internet();
    net
      .redirect('http://short.example/a', 'https://short.example/b?x=1#top', 301)
      .redirect('https://short.example/b?x=1', '/c d', 302)
      .redirect('https://short.example/c%20d', '//link.example/e', 303)
      .redirect('https://link.example/e', 'http://short.example/f', 307)
      .redirect('http://short.example/f', OURS, 308);
    expect(await net.check('http://short.example/a')).toEqual(ours);
    expect(net.asked).toEqual([
      'GET http://short.example/a',
      'GET https://short.example/b?x=1',
      'GET https://short.example/c%20d',
      'GET https://link.example/e',
      'GET http://short.example/f',
    ]);
    expect(net.dialled).toEqual([
      `${PUBLIC}:80`,
      `${PUBLIC}:443`,
      `${PUBLIC}:443`,
      `${PUBLIC_2}:443`,
      `${PUBLIC}:80`,
    ]);
  });

  it('follows five redirects and no sixth', async () => {
    const net = await internet();
    for (let i = 1; i <= 6; i += 1) {
      net.redirect(`http://short.example/${i}`, `http://short.example/${i + 1}`);
    }
    // From the second on, five redirects lead to the seventh page.
    expect(await net.check('http://short.example/2')).toEqual({
      outcome: 'elsewhere',
      status: 404,
    });
    expect(net.asked.splice(0)).toHaveLength(6);
    expect(await net.check('http://short.example/1')).toEqual({
      outcome: 'refused',
      why: 'redirects',
    });
    expect(net.asked.splice(0)).toHaveLength(6);
    net.redirect('http://short.example/6', OURS);
    expect(await net.check('http://short.example/2')).toEqual(ours);
    expect(await net.check('http://short.example/1')).toEqual({
      outcome: 'refused',
      why: 'redirects',
    });
    net.redirect('http://short.example/loop', '/loop');
    expect(await net.check('http://short.example/loop')).toEqual({
      outcome: 'refused',
      why: 'redirects',
    });
  });

  it('reads a Location in UTF-8, and one without a place to go as a page', async () => {
    const net = await internet();
    const answers = [
      'HTTP/1.1 302 Found\r\nLocation: https://streamerpay.example/games/ナイト?code=MAYA\r\n\r\n',
      'HTTP/1.1 302 Found\r\nLocation:\r\n\r\n',
    ];
    await net.raw(PUBLIC, (socket) => socket.once('data', () => socket.end(answers.shift() ?? '')));
    expect(await net.check('http://short.example/')).toEqual({
      outcome: 'ours',
      url: `https://streamerpay.example/games/${encodeURIComponent('ナイト')}?code=MAYA`,
      link: null,
    });
    expect(await net.check('http://short.example/')).toEqual({ outcome: 'elsewhere', status: 302 });
  });

  it('follows a page that sends its visitor on, as t.co does', async () => {
    const net = await internet();
    const refresh = `<meta http-equiv="refresh" content="0;URL=${OURS}">`;
    net
      .html('https://short.example/a', `<head><noscript>${refresh}</noscript></head>`)
      .html('https://short.example/b', '', { Refresh: `0;url=${OURS}` })
      .html('https://short.example/xhtml', refresh, { 'Content-Type': 'application/xhtml+xml' });
    for (const path of ['a', 'b', 'xhtml']) {
      expect(await net.check(`https://short.example/${path}`), path).toEqual(ours);
    }
    // Not from a picture, a plain text, an error page, or one that takes its time.
    net
      .html('https://short.example/text', refresh, { 'Content-Type': 'text/plain' })
      .html('https://short.example/none', refresh, {}, 404)
      .html('https://short.example/slow', refresh.replace('0;', '60;'));
    for (const [path, status] of [
      ['text', 200],
      ['none', 404],
      ['slow', 200],
    ] as const) {
      const found = await net.check(`https://short.example/${path}`);
      expect(found, path).toEqual({ outcome: 'elsewhere', status });
    }
  });

  it('gives the status of a page that is somebody else’s', async () => {
    const net = await internet();
    for (const status of [200, 204, 300, 403, 404, 410]) {
      net.html('http://short.example/', '<p>Merch, code MAYA</p>', {}, status);
      expect(await net.check('http://short.example/')).toEqual({ outcome: 'elsewhere', status });
    }
  });

  it('cannot say while a server is broken or too busy, or DNS has no address', async () => {
    const net = await internet();
    for (const status of [408, 429, 500, 503]) {
      net.html('http://short.example/', '', { Location: OURS }, status);
      const found = await net.check('http://short.example/');
      expect(found, String(status)).toEqual({ outcome: 'unreachable', why: 'answer' });
    }
    expect(await net.check('http://nobody.example/')).toEqual({
      outcome: 'unreachable',
      why: 'dns',
    });
  });

  it('tells the other side nothing about us', async () => {
    const net = await internet();
    net
      .redirect('http://short.example/a', 'http://link.example/b')
      .html('http://link.example/b', '');
    net.pages.set('http://short.example/a', (_request, response) => {
      response.writeHead(302, { Location: 'http://link.example/b', 'Set-Cookie': 'id=1' }).end();
    });
    await net.check('http://short.example/a');
    expect(net.asked).toHaveLength(2);
    expect(net.headers).toEqual({
      host: 'link.example',
      'user-agent': 'Mozilla/5.0 (compatible; LinkCheck/1.0)',
      accept: 'text/html,*/*;q=0.5',
      'accept-encoding': 'identity',
      connection: 'close',
    });
  });
});

/** Every way we know to write an address that is not public, in a link or a redirect. */
const PRIVATE_URLS: readonly (readonly [string, string])[] = [
  ['loopback', 'http://127.0.0.1/'],
  ['all of loopback', 'http://127.8.9.10/'],
  ['loopback, decimal', 'http://2130706433/'],
  ['loopback, octal', 'http://0177.0.0.1/'],
  ['loopback, hex', 'http://0x7f.0x0.0x0.0x1/'],
  ['loopback, one hex number', 'http://0x7f000001/'],
  ['loopback, short', 'http://127.1/'],
  ['loopback, mixed', 'http://0x7f.0.1/'],
  ['loopback, full-width digits', 'http://１２７.０.０.１/'],
  ['loopback, percent-encoded', 'http://%31%32%37.0.0.1/'],
  ['loopback, with a final dot', 'http://127.0.0.1./'],
  ['loopback, IPv6', 'http://[::1]/'],
  ['loopback, IPv6 in full', 'http://[0:0:0:0:0:0:0:1]/'],
  ['loopback, over https', 'https://127.0.0.1/'],
  ['this machine', 'http://0.0.0.0/'],
  ['this machine, short', 'http://0/'],
  ['this machine, IPv6', 'http://[::]/'],
  ['private 10/8', 'http://10.0.0.1/'],
  ['private 172.16/12', 'http://172.31.255.254/'],
  ['private 192.168/16', 'http://192.168.1.1/'],
  ['private IPv6', 'http://[fd12:3456:789a::1]/'],
  ['link-local', 'http://169.254.10.10/'],
  ['link-local IPv6', 'http://[fe80::1]/'],
  ['carrier NAT', 'http://100.64.0.1/'],
  ['metadata', 'http://169.254.169.254/latest/meta-data/iam/'],
  ['metadata, decimal', 'http://2852039166/latest/meta-data/'],
  ['metadata, octal', 'http://0251.0376.0251.0376/'],
  ['metadata, hex', 'http://0xa9fea9fe/'],
  ['metadata on AWS, IPv6', 'http://[fd00:ec2::254]/latest/meta-data/'],
  ['metadata on Alibaba Cloud', 'http://100.100.100.200/latest/meta-data/'],
  ['metadata on Oracle Cloud', 'http://192.0.0.192/latest/'],
  ['Azure’s own services', 'http://168.63.129.16/metadata/instance'],
  ['mapped into IPv6', 'http://[::ffff:127.0.0.1]/'],
  ['mapped into IPv6, hex', 'http://[::ffff:a9fe:a9fe]/'],
  ['compatible with IPv6', 'http://[::169.254.169.254]/'],
  ['NAT64', 'http://[64:ff9b::169.254.169.254]/'],
  ['NAT64 of a network’s own', 'http://[64:ff9b:1::10.0.0.1]/'],
  ['6to4', 'http://[2002:a9fe:a9fe::]/'],
  ['Teredo', 'http://[2001:0:7f00:1::]/'],
  ['multicast', 'http://224.0.0.1/'],
  ['broadcast', 'http://255.255.255.255/'],
];

const refusedAddress: LinkCheck = { outcome: 'refused', why: 'address' };

describe('AT-41 never fetches a private, loopback or cloud-metadata address', () => {
  it.each(PRIVATE_URLS)('in a link: %s', async (_name, url) => {
    const net = await internet();
    expect(await net.check(url)).toEqual(refusedAddress);
    expect([net.lookedUp, net.dialled]).toEqual([[], []]);
  });

  it.each(PRIVATE_URLS)('behind a redirect: %s', async (_name, url) => {
    const net = await internet();
    net.redirect('http://short.example/', url);
    expect(await net.check('http://short.example/')).toEqual(refusedAddress);
    // Only the redirect itself was fetched.
    expect(net.dialled).toEqual([`${PUBLIC}:80`]);
  });

  it('behind the last of several redirects, and behind a page’s own', async () => {
    const net = await internet();
    const metadata = 'http://169.254.169.254/latest/meta-data/';
    net
      .redirect('http://short.example/a', 'https://link.example/b')
      .redirect('https://link.example/b', 'http://short.example/c')
      .html('http://short.example/c', `<meta http-equiv="refresh" content="0;url=${metadata}">`)
      .html('http://short.example/d', '', { Refresh: `0;url=${metadata}` });
    expect(await net.check('http://short.example/a')).toEqual(refusedAddress);
    expect(await net.check('http://short.example/d')).toEqual(refusedAddress);
    expect(net.dialled).toEqual([
      `${PUBLIC}:80`,
      `${PUBLIC_2}:443`,
      `${PUBLIC}:80`,
      `${PUBLIC}:80`,
    ]);
  });

  it.each([
    ['127.0.0.1'],
    ['10.0.0.1'],
    ['169.254.169.254'],
    ['100.100.100.200'],
    ['0.0.0.0'],
    ['::1'],
    ['fe80::1'],
    ['fd00:ec2::254'],
    ['::ffff:169.254.169.254'],
    ['64:ff9b::a9fe:a9fe'],
    ['2002:7f00:1::'],
  ])('that DNS gives for a host, alone or among public ones: %s', async (address) => {
    const net = await internet();
    net
      .host('inside.example', [address])
      .host('first.example', [address, PUBLIC])
      .host('last.example', [PUBLIC, PUBLIC_V6, address])
      .redirect('http://short.example/', 'http://inside.example/');
    for (const host of ['inside.example', 'first.example', 'last.example']) {
      expect(await net.check(`http://${host}/`), host).toEqual(refusedAddress);
      expect(await net.check(`https://${host}/`), host).toEqual(refusedAddress);
    }
    expect(net.dialled).toEqual([]);
    expect(await net.check('http://short.example/')).toEqual(refusedAddress);
    expect(net.dialled).toEqual([`${PUBLIC}:80`]);
  });

  it('when DNS changes its answer after the check (rebinding)', async () => {
    const net = await internet();
    net
      .host('rebind.example', [PUBLIC], ['169.254.169.254'])
      .html('http://rebind.example/', 'a page');
    // The connection goes to the address that was checked. Nobody asks DNS a second time.
    expect(await net.check('http://rebind.example/')).toEqual({
      outcome: 'elsewhere',
      status: 200,
    });
    expect(net.lookedUp).toEqual(['rebind.example']);
    expect(net.dialled).toEqual([`${PUBLIC}:80`]);
    // The next hop to the same host is a new connection, so it is asked and checked again.
    net
      .host('rebind.example', [PUBLIC], ['169.254.169.254'])
      .redirect('http://rebind.example/', '/latest/meta-data/');
    expect(await net.check('http://rebind.example/')).toEqual(refusedAddress);
    expect(net.lookedUp).toEqual(['rebind.example', 'rebind.example', 'rebind.example']);
    expect(net.dialled).toEqual([`${PUBLIC}:80`, `${PUBLIC}:80`]);
  });

  it('with Node’s own DNS and connections, which get the address and not the name', async () => {
    const small = await internet();
    const { connect } = small;
    small.redirect('http://short.example/', OURS);
    const four = vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue([PUBLIC]);
    const none = Object.assign(new Error('queryAaaa ENODATA'), { code: 'ENODATA' });
    const six = vi.spyOn(Resolver.prototype, 'resolve6').mockRejectedValue(none);
    const lookup = vi.spyOn(dns, 'lookup');
    const real = net.connect;
    const dialled = vi
      .spyOn(net, 'connect')
      .mockImplementation(((options: net.TcpNetConnectOpts) =>
        options.host === '127.0.0.1'
          ? real(options)
          : connect(options.host ?? '', options.port)) as typeof net.connect);
    const check = linkChecker({ ourHosts: OUR_HOSTS });
    expect(await check('http://short.example/')).toEqual(ours);
    expect(four.mock.calls).toEqual([['short.example']]);
    expect(six.mock.calls).toEqual([['short.example']]);
    expect(dialled.mock.calls[0]).toEqual([{ host: PUBLIC, port: 80 }]);
    expect(small.dialled).toEqual([`${PUBLIC}:80`]);
    expect(lookup).not.toHaveBeenCalled();

    four.mockResolvedValue(['127.0.0.1']);
    dialled.mockClear();
    expect(await check('http://short.example/')).toEqual(refusedAddress);
    expect(await check('http://169.254.169.254/')).toEqual(refusedAddress);
    expect(dialled).not.toHaveBeenCalled();
  });
});

describe('what else a link may not do (plan 10.2)', () => {
  it.each([
    [
      'link',
      [
        '',
        ' ',
        'short.example',
        '/games/horror',
        'https://',
        'http://a b/',
        'http://[::1%25eth0]/',
      ],
    ],
    [
      'link',
      ['http://256.1.1.1/', 'http://1.2.3.4.5/', `http://short.example/${'x'.repeat(8192)}`],
    ],
    ['scheme', ['ftp://short.example/', 'file:///etc/passwd', 'gopher://short.example:80/_x']],
    ['scheme', ['javascript:alert(1)', 'data:text/html,x', 'ws://short.example/', 'about:blank']],
    [
      'credentials',
      [
        'http://user@short.example/',
        'https://user:pass@short.example/',
        'http://:p@short.example/',
      ],
    ],
    [
      'port',
      ['http://short.example:8080/', 'http://short.example:443/', 'https://short.example:80/'],
    ],
    [
      'port',
      ['http://short.example:22/', 'http://short.example:0/', 'https://short.example:8443/'],
    ],
  ] as const)('is refused for its %s: %j', async (why, links) => {
    const net = await internet();
    for (const link of links) {
      expect(await net.check(link), link).toEqual({ outcome: 'refused', why });
    }
    expect([net.lookedUp, net.dialled]).toEqual([[], []]);
    // And as the target of a redirect; what is no URL by itself may be one from a page.
    if (why === 'link') return;
    for (const link of links) {
      net.redirect('https://short.example/', link);
      expect(await net.check('https://short.example/'), link).toEqual({ outcome: 'refused', why });
    }
    expect(net.lookedUp).toEqual(links.map(() => 'short.example'));
    expect(net.dialled).toEqual(links.map(() => `${PUBLIC}:443`));
  });

  it('goes to a host’s next address when one fails, four in all', async () => {
    const net = await internet();
    net.dead('9.9.9.9', 'refuses');
    net.dead('9.9.9.10', 'silent');
    net
      .host('short.example', ['9.9.9.9', '9.9.9.10', PUBLIC_V6])
      .redirect('http://short.example/', OURS);
    expect(await net.check('http://short.example/')).toEqual(ours);
    expect(net.dialled.splice(0)).toEqual(['9.9.9.9:80', '9.9.9.10:80', `[${PUBLIC_V6}]:80`]);
    net.host('short.example', ['9.9.9.9', '9.9.9.9', '9.9.9.9', '9.9.9.9', PUBLIC]);
    expect(await net.check('http://short.example/')).toEqual({
      outcome: 'unreachable',
      why: 'answer',
    });
    expect(net.dialled).toHaveLength(4);
  });

  it('takes a certificate only for the host in the link, from an authority we trust', async () => {
    const net = await internet();
    net.host('other.example', [PUBLIC]);
    for (const host of ['short.example', 'other.example', '1.1.1.1']) {
      net.redirect(`https://${host}/`, OURS);
    }
    const noAnswer = { outcome: 'unreachable', why: 'answer' };
    expect(await net.check('https://short.example/')).toEqual(ours);
    expect(await net.check('https://1.1.1.1/')).toEqual(ours);
    expect(await net.check('https://other.example/')).toEqual(noAnswer);
    expect(net.asked).toEqual(['GET https://short.example/', 'GET https://1.1.1.1/']);
    const { resolve, connect } = net;
    // Nor may the environment switch that off, which Node warns about.
    const usual = linkChecker({ ourHosts: OUR_HOSTS, resolve, connect });
    vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    try {
      expect(await usual('https://short.example/')).toEqual(noAnswer);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['hangs up at once', ''],
    ['talks something else', 'SSH-2.0-OpenSSH_9.6\r\n'],
    [
      'answers with a broken page',
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n',
    ],
    [
      'changes the protocol',
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n',
    ],
    ['changes it to none', 'HTTP/1.1 101 Switching Protocols\r\n\r\n'],
  ])('has no answer from a server that %s', async (_name, said) => {
    const net = await internet();
    await net.raw(PUBLIC, (socket) => {
      socket.once('data', () => (said ? socket.write(said) : socket.end()));
    });
    const noAnswer = { outcome: 'unreachable', why: 'answer' };
    expect(await net.check('http://short.example/')).toEqual(noAnswer);
    expect(await net.check('https://short.example/')).toEqual(noAnswer);
  });
});

describe('64 KB for all of it (plan 10.2)', () => {
  const KB = 1024;
  /** What may come in on top, in the last piece that Node reads from the network. */
  const PIECE = 64 * KB;
  const forever = (to: Writable, text: string) => {
    const more = () => {
      while (!to.destroyed && to.write(text));
      to.once('drain', more);
    };
    more();
  };
  const tooMuch: LinkCheck = { outcome: 'refused', why: 'size' };

  it.each(['http', 'https'])(
    'stops an endless page over %s, and goes by what came',
    async (scheme) => {
      const net = await internet();
      const url = `${scheme}://short.example/`;
      const endless =
        (start: string): RequestListener =>
        (_request, response) => {
          response.writeHead(200, { 'Content-Type': 'text/html' }).write(start);
          forever(response, '<p>and so on</p>'.repeat(1000));
        };
      net.pages.set(url, endless(`<meta http-equiv="refresh" content="0;url=${OURS}">`));
      expect(await net.check(url)).toEqual(ours);
      expect(net.bytesRead).toBeLessThanOrEqual(64 * KB + PIECE);
      net.pages.set(url, endless('<title>Merch</title>'));
      expect(await net.check(url)).toEqual({ outcome: 'elsewhere', status: 200 });
      expect(net.bytesRead).toBeLessThanOrEqual(2 * (64 * KB + PIECE));
    },
  );

  it.each([
    ['headers', 'HTTP/1.1 200 OK\r\n', `X-Filler: ${'x'.repeat(1000)}\r\n`],
    ['one header', 'HTTP/1.1 200 OK\r\nX-Filler: ', 'x'.repeat(1000)],
    ['answers before the answer', '', 'HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n'],
  ])('stops endless %s', async (_name, start, more) => {
    const net = await internet();
    await net.raw(PUBLIC, (socket) => {
      socket.once('data', () => {
        socket.write(start);
        forever(socket, more);
      });
    });
    expect(await net.check('http://short.example/')).toEqual(tooMuch);
    expect(net.bytesRead).toBeLessThanOrEqual(64 * KB + PIECE);
  });

  it('takes no more than 16 KB of headers', async () => {
    const net = await internet();
    await net.raw(PUBLIC, (socket) => {
      const header = `X-Filler: ${'x'.repeat(20 * KB)}`;
      socket.once('data', () => socket.write(`HTTP/1.1 200 OK\r\n${header}`));
    });
    expect(await net.check('http://short.example/')).toEqual(tooMuch);
  });

  it('may run out before the next site has shown its certificate', async () => {
    const net = await internet();
    let left = 0;
    await net.raw(PUBLIC, (socket) => {
      const on = '<meta http-equiv="refresh" content="0;url=https://link.example/">';
      const page = `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n${on}`;
      socket.once('data', () => socket.end(page.padEnd(64 * KB - left)));
    });
    left = 5 * KB;
    expect(await net.check('http://short.example/')).toEqual({ outcome: 'elsewhere', status: 404 });
    expect(net.asked.splice(0)).toEqual(['GET https://link.example/']);
    left = 300;
    expect(await net.check('http://short.example/')).toEqual(tooMuch);
    expect(net.asked).toEqual([]);
  });

  it('counts what TLS says for itself: tickets for a next visit, without end', async () => {
    const net = await internet();
    const server = spawn(
      'openssl',
      [
        's_server',
        '-accept',
        '127.0.0.1:0',
        '-tls1_3',
        '-num_tickets',
        '2000000000',
        '-www',
      ].concat(['-key', keyFile, '-cert', certFile]),
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      let said = '';
      for await (const chunk of server.stdout) {
        said += String(chunk);
        const port = /^ACCEPT .*:(\d+)$/m.exec(said)?.[1];
        if (port) {
          net.put(PUBLIC, Number(port));
          break;
        }
      }
      expect(await net.check('https://short.example/')).toEqual(tooMuch);
      expect(net.bytesRead).toBeGreaterThanOrEqual(64 * KB);
      expect(net.bytesRead).toBeLessThanOrEqual(64 * KB + PIECE);
    } finally {
      server.kill();
    }
  });

  it('counts what every hop brings', async () => {
    const net = await internet();
    const filler = '<p>filler</p>'.repeat((30 * KB) / 13);
    for (let i = 1; i <= 4; i += 1) {
      const on = `<meta http-equiv="refresh" content="0;url=/${i + 1}">`;
      net.html(`http://short.example/${i}`, `${on}${filler}`);
    }
    // The third page is cut off. What it says at its start still counts, but asks for more.
    expect(await net.check('http://short.example/1')).toEqual(tooMuch);
    expect(net.asked).toHaveLength(3);
    expect(net.bytesRead).toBeLessThanOrEqual(64 * KB + PIECE);
    net.html('http://short.example/3', `<meta http-equiv="refresh" content="0;${OURS}">${filler}`);
    expect(await net.check('http://short.example/1')).toEqual(ours);
  });

  it('does not unpack a page, however much is in it', async () => {
    const net = await internet();
    const bomb = gzipSync(
      Buffer.concat([
        Buffer.from(`<meta http-equiv="refresh" content="0;url=${OURS}">`),
        Buffer.alloc(50 * KB * KB, ' '),
      ]),
    );
    for (const encoding of ['gzip', 'br', 'deflate', 'gzip, gzip', 'x-gzip']) {
      net.pages.set('http://short.example/', (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': encoding });
        response.end(bomb);
      });
      const before = net.bytesRead;
      const found = await net.check('http://short.example/');
      expect(found, encoding).toEqual({ outcome: 'elsewhere', status: 200 });
      expect(net.bytesRead - before).toBeLessThanOrEqual(PIECE + KB);
    }
  });
});

describe('5 seconds for all of it (plan 10.2)', () => {
  const drip = (socket: Socket, start: string, more: string) => {
    socket.write(start);
    const timer = setInterval(() => socket.write(more), 100);
    socket.on('close', () => clearInterval(timer));
  };
  /** Each talks to whoever has asked for `http://short.example/`. */
  const SERVERS: Readonly<Record<string, (socket: Socket) => void>> = {
    'never says a word': () => undefined,
    'drips its headers': (socket) => drip(socket, 'HTTP/1.1 200 OK\r\n', 'X-A: b\r\n'),
    'drips its page': (socket) =>
      drip(socket, 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n', '<p>and so on</p>'),
    'promises more than it sends': (socket) =>
      socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 9\r\n\r\n<p>'),
  };

  it('ends with the time, wherever it is', { timeout: 30_000 }, async () => {
    const checks = new Map<string, Promise<LinkCheck>>();
    for (const [name, talk] of Object.entries(SERVERS)) {
      const net = await internet();
      await net.raw(PUBLIC, (socket) => {
        socket.once('data', () => talk(socket));
      });
      checks.set(name, net.check('http://short.example/'));
    }
    const handshake = await internet();
    await handshake.raw(PUBLIC, () => undefined);
    checks.set('never shakes hands', handshake.check('https://short.example/'));
    const slow = await internet();
    for (let i = 1; i <= 5; i += 1) {
      slow.pages.set(`http://short.example/${i}`, (_request, response) => {
        setTimeout(() => response.writeHead(302, { Location: `/${i + 1}` }).end(), 1_300);
      });
    }
    checks.set('takes its time at every hop', slow.check('http://short.example/1'));
    const silentDns = linkChecker({
      ourHosts: OUR_HOSTS,
      resolve: (_host, signal) => once(signal, 'abort').then(() => []),
      connect: () => expect.fail('there is nowhere to connect to'),
    });
    checks.set('has a DNS server that never answers', silentDns('http://short.example/'));

    const started = performance.now();
    const took = new Map<string, number>();
    for (const [name, check] of checks) {
      void check.then(() => took.set(name, performance.now() - started));
    }
    const found = await Promise.all(checks.values());
    expect(found).toEqual(found.map(() => ({ outcome: 'unreachable', why: 'timeout' })));
    for (const name of checks.keys()) {
      expect(took.get(name), name).toBeGreaterThan(4_500);
      expect(took.get(name), name).toBeLessThan(10_000);
    }
    expect(slow.asked).toHaveLength(4);
  });
});

describe('a link check that its job ends', () => {
  it('stops at once, wherever it is', async () => {
    const net = await internet();
    const waiting = new Promise<void>((asked) => {
      net.pages.set('http://short.example/', () => asked());
    });
    const job = new AbortController();
    const check = net.check('http://short.example/', { signal: job.signal });
    await waiting;
    job.abort(new Error('the worker stops'));
    await expect(check).rejects.toThrow('the worker stops');
    // One that has ended already never starts.
    net.dialled.length = 0;
    const late = net.check('http://short.example/', { signal: job.signal });
    await expect(late).rejects.toThrow('the worker stops');
    expect(net.dialled).toEqual([]);
  });

  it('stops asking DNS too', async () => {
    let cancelled: (error: Error) => void = () => undefined;
    const answer = new Promise<never>((_resolve, reject) => {
      cancelled = reject;
    });
    vi.spyOn(Resolver.prototype, 'resolve4').mockReturnValue(answer);
    vi.spyOn(Resolver.prototype, 'resolve6').mockReturnValue(answer);
    vi.spyOn(Resolver.prototype, 'cancel').mockImplementation(() =>
      cancelled(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' })),
    );
    const job = new AbortController();
    const check = linkChecker({ ourHosts: OUR_HOSTS })('http://short.example/', job);
    job.abort(new Error('the worker stops'));
    await expect(check).rejects.toThrow('the worker stops');
  });

  it.each([
    [
      'before the connection',
      () => {
        throw new TypeError('a mistake of ours');
      },
    ],
    [
      'while it is made',
      () => {
        const socket = new net.Socket();
        process.nextTick(() => socket.destroy(new TypeError('a mistake of ours')));
        return socket;
      },
    ],
  ])('does not pass a mistake of ours off as the link’s: %s', async (_when, connect) => {
    const check = linkChecker({ ourHosts: OUR_HOSTS, resolve: async () => [PUBLIC], connect });
    await expect(check('http://short.example/')).rejects.toThrow('a mistake of ours');
  });
});
