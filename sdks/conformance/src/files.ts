import { randomUUID } from 'node:crypto';

import type { WireAnswer, WireRequest } from './world';

interface Grant {
  method: 'GET' | 'PUT';
  until: number;
  /** What has to come with the request, in small letters. */
  headers: Record<string, string>;
}

/**
 * Stands in for the storage of builds and crash logs. An address from here lets somebody do one
 * thing with one file for a while, as a presigned URL of DigitalOcean Spaces does, and is as strict
 * about the headers.
 */
export class FileStore {
  readonly #grants = new Map<string, Grant>();
  /** What the addresses begin with. */
  base = '';

  async presignPut(
    key: string,
    options: { from: Date; expiresInSeconds: number; contentLength: number; contentType: string },
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const headers = {
      'Content-Length': String(options.contentLength),
      'Content-Type': options.contentType,
      'x-amz-acl': 'private',
    };
    return { url: this.#grant('PUT', key, options, headers), headers };
  }

  async presignGet(
    key: string,
    options: { from: Date; expiresInSeconds: number },
  ): Promise<string> {
    return this.#grant('GET', key, options, {});
  }

  /** What the storage answers. It keeps nothing: the wire has the file. */
  answer({ method, path, headers }: WireRequest, now: Date): WireAnswer {
    const grant = this.#grants.get(path);
    const good =
      grant?.method === method &&
      now.getTime() < grant.until &&
      // Whoever sends two kinds of proof at once is turned away.
      headers.authorization === undefined &&
      Object.entries(grant.headers).every(([name, value]) => headers[name] === value) &&
      // It would ask for more than the address gives.
      Object.keys(headers).every((name) => !name.startsWith('x-amz-') || name in grant.headers);
    const body = good ? '' : '<Error><Code>AccessDenied</Code></Error>';
    return {
      status: good ? 200 : 403,
      headers: { 'content-type': 'application/xml' },
      body: Buffer.from(body),
    };
  }

  #grant(
    method: Grant['method'],
    key: string,
    { from, expiresInSeconds }: { from: Date; expiresInSeconds: number },
    headers: Record<string, string>,
  ): string {
    const url = new URL(`${this.base}/files/${key}?signature=${randomUUID()}`);
    this.#grants.set(url.pathname + url.search, {
      method,
      until: from.getTime() + expiresInSeconds * 1000,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
      ),
    });
    return url.href;
  }
}
