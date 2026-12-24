import { createHash, randomBytes } from 'node:crypto';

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
 * A local stand-in for Google's sign-in (M1a.25), so the UI checks sign in end to end without
 * Google. It checks what Google checks (the client's Basic credentials, the redirect URL, a code
 * used once, and PKCE: the verifier must hash to the challenge the sign-in began with) and keeps
 * what it issued, so a check can prove the app asked only for `openid email profile`, asked for no
 * offline access, and stored no token.
 *
 * `/o/oauth2/v2/auth` shows a consent page whose form takes the account to sign in as: its ID and
 * address, and whether Google has verified the address.
 */

export const MOCK_GOOGLE_CLIENT = {
  id: '100000000000-e2emockgoogleclient.apps.googleusercontent.com',
  secret: 'e2e-mock-google-secret-0000000000',
} as const;

export interface MockGoogleRecord {
  /** Every authorization request's `scope` and `access_type`, as sent. */
  requests: { scope: string; accessType: string | null }[];
  /** Every token issued. */
  tokens: { accessToken: string; idToken: string; subject: string }[];
}

interface PendingCode {
  subject: string;
  email: string;
  verified: boolean;
  redirectUri: string;
  challenge: string;
  used: boolean;
}

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function startMockGoogle(port: number): Promise<MockServer> {
  const codes = new Map<string, PendingCode>();
  const record: MockGoogleRecord = { requests: [], tokens: [] };

  return serve(port, async (request, response, url) => {
    const query = url.searchParams;
    if (request.method === 'GET' && url.pathname === '/o/oauth2/v2/auth') {
      if (
        query.get('client_id') !== MOCK_GOOGLE_CLIENT.id ||
        query.get('response_type') !== 'code' ||
        query.get('code_challenge_method') !== 'S256' ||
        !/^[A-Za-z0-9_-]{43}$/.test(query.get('code_challenge') ?? '')
      ) {
        response.writeHead(400).end('bad authorization request');
        return;
      }
      record.requests.push({
        scope: query.get('scope') ?? '',
        accessType: query.get('access_type'),
      });
      html(
        response,
        page(
          'Mock Google',
          `<h1>Mock Google</h1>
<p>Sign in to StreamerPay (${escapeHtml(query.get('scope') ?? '')})</p>
<form method="get" action="/decide">${hiddenInputs(query, ['redirect_uri', 'state', 'code_challenge'])}
<label>Google ID <input name="sub"></label>
<label>Email <input name="email"></label>
<label><input type="checkbox" name="verified" value="yes" checked> Verified</label>
<button name="decision" value="allow">Continue</button>
<button name="decision" value="deny">Cancel</button>
</form>`,
        ),
      );
      return;
    }
    if (request.method === 'GET' && url.pathname === '/decide') {
      const redirect = new URL(query.get('redirect_uri') ?? '');
      redirect.searchParams.set('state', query.get('state') ?? '');
      if (query.get('decision') !== 'allow') {
        redirect.searchParams.set('error', 'access_denied');
      } else {
        const code = `4/${randomBytes(24).toString('base64url')}`;
        codes.set(code, {
          subject: query.get('sub') ?? '',
          email: query.get('email') ?? '',
          verified: query.get('verified') === 'yes',
          redirectUri: query.get('redirect_uri') ?? '',
          challenge: query.get('code_challenge') ?? '',
          used: false,
        });
        redirect.searchParams.set('code', code);
        redirect.searchParams.set('scope', 'email profile openid');
      }
      response.writeHead(302, { Location: redirect.toString() }).end();
      return;
    }
    if (request.method === 'POST' && url.pathname === '/token') {
      const form = await readForm(request);
      const basic = Buffer.from(`${MOCK_GOOGLE_CLIENT.id}:${MOCK_GOOGLE_CLIENT.secret}`);
      if (request.headers.authorization !== `Basic ${basic.toString('base64')}`) {
        json(response, 401, { error: 'invalid_client' });
        return;
      }
      const pending = codes.get(form.get('code') ?? '');
      const hashed = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');
      if (
        form.get('grant_type') !== 'authorization_code' ||
        !pending ||
        pending.used ||
        pending.redirectUri !== form.get('redirect_uri') ||
        pending.challenge !== hashed
      ) {
        json(response, 400, { error: 'invalid_grant', error_description: 'Bad Request' });
        return;
      }
      pending.used = true;
      const now = Math.floor(Date.now() / 1000);
      const accessToken = `ya29.${randomBytes(40).toString('base64url')}`;
      const idToken = [
        part({ alg: 'RS256', kid: 'mock', typ: 'JWT' }),
        part({
          iss: 'https://accounts.google.com',
          azp: MOCK_GOOGLE_CLIENT.id,
          aud: MOCK_GOOGLE_CLIENT.id,
          sub: pending.subject,
          email: pending.email,
          email_verified: pending.verified,
          iat: now,
          exp: now + 3600,
        }),
        randomBytes(64).toString('base64url'),
      ].join('.');
      record.tokens.push({ accessToken, idToken, subject: pending.subject });
      json(response, 200, {
        access_token: accessToken,
        expires_in: 3599,
        scope:
          'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile',
        token_type: 'Bearer',
        id_token: idToken,
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/__mock/record') json(response, 200, record);
  });
}
