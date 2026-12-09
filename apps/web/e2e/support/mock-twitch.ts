import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A local stand-in for Twitch's OAuth and Helix endpoints (M1a.24), so the UI checks sign in end
 * to end without Twitch. It checks what Twitch checks (the client, the redirect URL, a code used
 * once, the bearer token and Client-Id) and keeps what it issued, so a check can prove the app
 * asked only for `user:read:email`, revoked the token, and stored it nowhere.
 *
 * `/oauth2/authorize` shows a consent page whose form takes the account to sign in as: an ID,
 * login, display name and email (empty for an account without one), with Authorize and Cancel.
 */

export const MOCK_TWITCH_CLIENT = {
  id: 'e2emocktwitchclient000000000000',
  secret: 'e2e-mock-twitch-secret-0000000000',
} as const;

export interface MockAccount {
  id: string;
  login: string;
  displayName: string;
  email: string;
}

export interface MockTwitchRecord {
  /** Every authorization request's `scope`, as sent. */
  scopes: string[];
  /** Every token issued, and whether it was revoked. */
  tokens: { accessToken: string; refreshToken: string; revoked: boolean; userId: string }[];
}

interface PendingCode {
  account: MockAccount;
  redirectUri: string;
  used: boolean;
}

const html = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mock Twitch</title></head><body>${body}</body></html>`;

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

export function startMockTwitch(port: number): Promise<{ server: Server; origin: string }> {
  const codes = new Map<string, PendingCode>();
  const record: MockTwitchRecord = { scopes: [], tokens: [] };
  const accounts = new Map<string, MockAccount>();

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', `http://localhost:${port}`);
      if (request.method === 'GET' && url.pathname === '/oauth2/authorize') {
        const query = url.searchParams;
        if (
          query.get('client_id') !== MOCK_TWITCH_CLIENT.id ||
          query.get('response_type') !== 'code'
        ) {
          response.writeHead(400).end('unknown client');
          return;
        }
        record.scopes.push(query.get('scope') ?? '');
        const hidden = ['redirect_uri', 'state']
          .map(
            (name) =>
              `<input type="hidden" name="${name}" value="${escape(query.get(name) ?? '')}">`,
          )
          .join('');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(
          html(`<h1>Mock Twitch</h1>
<p>StreamerPay wants to: View your email address (${escape(query.get('scope') ?? '')})</p>
<form method="get" action="/oauth2/decide">${hidden}
<label>Twitch ID <input name="id"></label>
<label>Login <input name="login"></label>
<label>Display name <input name="display_name"></label>
<label>Email <input name="email"></label>
<button name="decision" value="allow">Authorize</button>
<button name="decision" value="deny">Cancel</button>
</form>`),
        );
        return;
      }
      if (request.method === 'GET' && url.pathname === '/oauth2/decide') {
        const query = url.searchParams;
        const redirect = new URL(query.get('redirect_uri') ?? '');
        redirect.searchParams.set('state', query.get('state') ?? '');
        if (query.get('decision') !== 'allow') {
          redirect.searchParams.set('error', 'access_denied');
          redirect.searchParams.set('error_description', 'The user denied you access');
        } else {
          const account: MockAccount = {
            id: query.get('id') ?? '',
            login: query.get('login') ?? '',
            displayName: query.get('display_name') || (query.get('login') ?? ''),
            email: query.get('email') ?? '',
          };
          const code = randomBytes(15).toString('hex');
          codes.set(code, { account, redirectUri: query.get('redirect_uri') ?? '', used: false });
          redirect.searchParams.set('code', code);
          redirect.searchParams.set('scope', 'user:read:email');
        }
        response.writeHead(302, { Location: redirect.toString() }).end();
        return;
      }
      if (request.method === 'POST' && url.pathname === '/oauth2/token') {
        const form = await readForm(request);
        const pending = codes.get(form.get('code') ?? '');
        if (
          form.get('client_id') !== MOCK_TWITCH_CLIENT.id ||
          form.get('client_secret') !== MOCK_TWITCH_CLIENT.secret
        ) {
          json(response, 403, { status: 403, message: 'invalid client secret' });
          return;
        }
        if (
          form.get('grant_type') !== 'authorization_code' ||
          !pending ||
          pending.used ||
          pending.redirectUri !== form.get('redirect_uri')
        ) {
          json(response, 400, { status: 400, message: 'Invalid authorization code' });
          return;
        }
        pending.used = true;
        const accessToken = randomBytes(15).toString('hex');
        const refreshToken = randomBytes(25).toString('hex');
        accounts.set(accessToken, pending.account);
        record.tokens.push({
          accessToken,
          refreshToken,
          revoked: false,
          userId: pending.account.id,
        });
        json(response, 200, {
          access_token: accessToken,
          expires_in: 14_400,
          refresh_token: refreshToken,
          scope: ['user:read:email'],
          token_type: 'bearer',
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/helix/users') {
        const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
        const account = accounts.get(token);
        const live = record.tokens.find((t) => t.accessToken === token && !t.revoked);
        if (!account || !live || request.headers['client-id'] !== MOCK_TWITCH_CLIENT.id) {
          json(response, 401, {
            error: 'Unauthorized',
            status: 401,
            message: 'Invalid OAuth token',
          });
          return;
        }
        json(response, 200, {
          data: [
            {
              id: account.id,
              login: account.login,
              display_name: account.displayName,
              type: '',
              broadcaster_type: '',
              description: '',
              profile_image_url: '',
              offline_image_url: '',
              view_count: 0,
              ...(account.email ? { email: account.email } : {}),
              created_at: '2020-01-01T00:00:00Z',
            },
          ],
        });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/oauth2/revoke') {
        const form = await readForm(request);
        const issued = record.tokens.find((t) => t.accessToken === form.get('token'));
        if (form.get('client_id') !== MOCK_TWITCH_CLIENT.id || !issued) {
          json(response, 400, { status: 400, message: 'Invalid token' });
          return;
        }
        issued.revoked = true;
        response.writeHead(200).end();
        return;
      }
      if (request.method === 'GET' && url.pathname === '/__mock/record') {
        json(response, 200, record);
        return;
      }
      response.writeHead(404).end();
    })().catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      resolve({ server, origin: `http://localhost:${port}` });
    });
  });
}
