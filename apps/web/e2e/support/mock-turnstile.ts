import { randomBytes } from 'node:crypto';

import { html, json, page, readForm, serve, type MockServer } from './mock-http';

/** The keys the dev server is given, shaped as real ones: only a published test key skips rules. */
export const MOCK_TURNSTILE = {
  siteKey: '0x4MOCKMOCKMOCKMOCK',
  secret: '0x4mock-secret-mock-secret-mock',
} as const;

/**
 * Cloudflare's script, as far as our form uses it. The challenge runs in a frame of its own origin,
 * as the real one does, so a policy that does not open for the frame stops it here too. A check can
 * age a token by hand, instead of waiting the five minutes it lasts.
 */
const SCRIPT = `(() => {
  const origin = new URL(document.currentScript.src).origin;
  const widgets = new Map();
  let made = 0;
  const run = (id) => {
    const widget = widgets.get(id);
    widget.frame?.remove();
    const frame = document.createElement('iframe');
    frame.hidden = true;
    const { sitekey, action } = widget.options;
    frame.src = origin + '/turnstile/v0/frame?' + new URLSearchParams({ id, sitekey, action });
    widget.container.append(frame);
    widget.frame = frame;
  };
  addEventListener('message', ({ origin: from, data }) => {
    const options = from === origin && widgets.get(data.id)?.options;
    if (!options) return;
    if (data.token) options.callback(data.token);
    else options['error-callback'](data.error);
  });
  addEventListener('mock-turnstile-expire', () => {
    for (const { options } of widgets.values()) options['expired-callback']();
  });
  window.turnstile = {
    render(container, options) {
      const id = 'mock-widget-' + (made += 1);
      widgets.set(id, { container, options });
      run(id);
      return id;
    },
    reset: run,
    remove(id) {
      widgets.get(id)?.frame.remove();
      widgets.delete(id);
    },
  };
})();`;

/**
 * A local stand-in for Cloudflare Turnstile (plan 3.10): the widget's script, the frame its
 * challenge runs in, and the check our server makes, which takes each token once and tells the
 * site and the action it was made for. Everybody passes.
 */
export function startMockTurnstile(port: number): Promise<MockServer> {
  const tokens = new Map<string, { hostname: string; action: string }>();
  return serve(port, async (request, response, url) => {
    if (request.method === 'GET' && url.pathname === '/turnstile/v0/api.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      response.end(SCRIPT);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/turnstile/v0/frame') {
      const site = new URL(request.headers.referer ?? 'http://nowhere.invalid');
      const id = url.searchParams.get('id') ?? '';
      const said: Record<string, string> = { id };
      if (url.searchParams.get('sitekey') === MOCK_TURNSTILE.siteKey) {
        said.token = `mock.${randomBytes(24).toString('base64url')}`;
        tokens.set(said.token, {
          hostname: site.hostname,
          action: url.searchParams.get('action') ?? '',
        });
      } else {
        said.error = '400020';
      }
      html(
        response,
        page('Challenge', `<script>parent.postMessage(${JSON.stringify(said)}, '*')</script>`),
      );
      return;
    }
    if (request.method === 'POST' && url.pathname === '/turnstile/v0/siteverify') {
      const form = await readForm(request);
      if (form.get('secret') !== MOCK_TURNSTILE.secret) {
        json(response, 200, { success: false, 'error-codes': ['invalid-input-secret'] });
        return;
      }
      const token = form.get('response') ?? '';
      const made = tokens.get(token);
      tokens.delete(token);
      json(
        response,
        200,
        made
          ? { success: true, 'error-codes': [], ...made }
          : { success: false, 'error-codes': ['timeout-or-duplicate'] },
      );
    }
  });
}
