import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** What the local stand-ins for the sign-in platforms share (`mock-twitch.ts`, `mock-google.ts`). */

export interface MockServer {
  server: Server;
  origin: string;
}

export const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The authorization request's own values, carried through the consent page's form. */
export const hiddenInputs = (query: URLSearchParams, names: readonly string[]) =>
  names
    .map(
      (name) => `<input type="hidden" name="${name}" value="${escapeHtml(query.get(name) ?? '')}">`,
    )
    .join('');

export async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

export function html(response: ServerResponse, body: string): void {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(body);
}

/** Serves `handle` on `port`; a request it leaves unanswered is a 404, one that throws a 500. */
export function serve(
  port: number,
  handle: (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<void>,
): Promise<MockServer> {
  const origin = `http://localhost:${port}`;
  const server = createServer((request, response) => {
    handle(request, response, new URL(request.url ?? '/', origin)).then(
      () => {
        if (!response.writableEnded) response.writeHead(404).end();
      },
      (error: unknown) => {
        response.writeHead(500).end(String(error));
      },
    );
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      resolve({ server, origin });
    });
  });
}
