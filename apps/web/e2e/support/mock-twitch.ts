import { randomBytes } from 'node:crypto';
import { text } from 'node:stream/consumers';

import { TwitchStandIn } from '@sp/integrations/fixtures';

import {
  escapeHtml,
  hiddenInputs,
  html,
  json,
  page,
  readForm,
  serve,
  type MockServer,
} from './mock-http';

/**
 * A local stand-in for Twitch's OAuth and Helix endpoints (M1a.24), so the UI checks sign in end
 * to end without Twitch. It checks what Twitch checks (the client, the redirect URL, a code used
 * once, the bearer token and Client-Id) and keeps what it issued, so a check can prove the app
 * asked only for `user:read:email`, revoked the token, and stored it nowhere.
 *
 * `/oauth2/authorize` shows a consent page whose form takes the account to sign in as: an ID,
 * login, display name and email (empty for an account without one), with Authorize and Cancel.
 *
 * It also gives our application its own token, and with it the games that Twitch and IGDB list
 * (M1b.17), which are made up.
 *
 * Its first page is the player of `player.twitch.tv` (M1b.42), as far as a page that embeds it can
 * tell: it opens inside the domain it is told is its `parent`, and nowhere else.
 */

export const MOCK_TWITCH_CLIENT = {
  id: 'e2emocktwitchclient000000000000',
  secret: 'e2e-mock-twitch-secret-0000000000',
} as const;

/** The one game that IGDB and Twitch both have here; IGDB alone has a "Night Shift" too. */
export const MOCK_GAME = {
  name: 'Night Shift: Dubai',
  igdbId: 301_204,
  categoryId: '1264310518',
} as const;

const APP_TOKEN = 'e2e-mock-app-token';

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
  /** Every player opened: the channel it plays, and the page's domain it was asked for with. */
  players: { channel: string | null; parent: string | null; autoplay: string | null }[];
}

interface PendingCode {
  account: MockAccount;
  redirectUri: string;
  used: boolean;
}

export function startMockTwitch(port: number): Promise<MockServer> {
  const codes = new Map<string, PendingCode>();
  const record: MockTwitchRecord = { scopes: [], tokens: [], players: [] };
  const accounts = new Map<string, MockAccount>();
  const lists = new TwitchStandIn();
  lists.games.push(
    { ...MOCK_GAME, released: new Date('2027-02-01T00:00:00Z'), developer: 'Sample Studio' },
    { name: 'Night Shift', igdbId: 88_120, categoryId: null },
    { name: 'Just Chatting', igdbId: null, categoryId: '509658' },
  );

  return serve(port, async (request, response, url) => {
    if (request.method === 'GET' && url.pathname === '/') {
      const asked = (name: string) => url.searchParams.get(name);
      const [channel, parent] = [asked('channel'), asked('parent')];
      record.players.push({ channel, parent, autoplay: asked('autoplay') });
      response.setHeader(
        'Content-Security-Policy',
        `frame-ancestors ${parent ? `http://${parent}:* https://${parent}` : "'none'"}`,
      );
      const name = escapeHtml(channel ?? '');
      html(response, page(`${name} - Twitch`, `<button>Mute ${name}</button>`));
      return;
    }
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
      html(
        response,
        page(
          'Mock Twitch',
          `<h1>Mock Twitch</h1>
<p>StreamerPay wants to: View your email address (${escapeHtml(query.get('scope') ?? '')})</p>
<form method="get" action="/oauth2/decide">${hiddenInputs(query, ['redirect_uri', 'state'])}
<label>Twitch ID <input name="id"></label>
<label>Login <input name="login"></label>
<label>Display name <input name="display_name"></label>
<label>Email <input name="email"></label>
<button name="decision" value="allow">Authorize</button>
<button name="decision" value="deny">Cancel</button>
</form>`,
        ),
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
      if (form.get('grant_type') === 'client_credentials') {
        json(response, 200, {
          access_token: APP_TOKEN,
          expires_in: 5_000_000,
          token_type: 'bearer',
        });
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
    if (url.pathname === '/helix/games' || url.pathname === '/v4/games') {
      if (
        request.headers.authorization !== `Bearer ${APP_TOKEN}` ||
        request.headers['client-id'] !== MOCK_TWITCH_CLIENT.id
      ) {
        json(response, 401, { status: 401, message: 'Invalid OAuth token' });
        return;
      }
      const { method = 'GET' } = request;
      const body = method === 'GET' ? null : await text(request);
      const answer = await lists.settings.fetch?.(url.toString(), { method, body });
      json(response, answer?.status ?? 500, await answer?.json());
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
  });
}
