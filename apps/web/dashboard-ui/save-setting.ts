import { NEW_ADDRESS_PATH } from '@sp/domain/links';

import type { SettingChange } from '../lib/dashboard-settings';

export type Saved = { ok: true } | { ok: false; code: string; message: string };

const OFFLINE: Saved = {
  ok: false,
  code: 'offline',
  message: 'We couldn’t reach StreamerPay. Try again.',
};

/** Why the server refused, from its error answer. */
async function refusal(response: Response): Promise<Saved> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  return {
    ok: false,
    code: body?.error?.code ?? 'failed',
    message: body?.error?.message ?? 'That didn’t work. Try again.',
  };
}

/** A save goes through when they leave the page right after it. */
const POST = { method: 'POST', credentials: 'same-origin', keepalive: true } as const;

async function postJson(path: string, body: unknown): Promise<Saved> {
  try {
    const response = await fetch(path, {
      ...POST,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.ok ? { ok: true } : await refusal(response);
  } catch {
    return OFFLINE;
  }
}

/** Saves one of the creator's settings; says what went wrong when it did not. */
export const saveSetting = (change: SettingChange): Promise<Saved> =>
  postJson('/dashboard/settings/save', change);

/** Asks for the link that confirms a new address of theirs, sent there. */
export const askNewAddress = (email: string): Promise<Saved> =>
  postJson(`${NEW_ADDRESS_PATH}/ask`, { email });

/** Saves the theme or the motion setting, which live in a cookie (design 6.4, 12.3). */
export async function saveCookieSetting(name: 'theme' | 'motion', value: string): Promise<Saved> {
  try {
    const response = await fetch(`/settings/${name}`, {
      ...POST,
      body: new URLSearchParams({ [name]: value }),
      // The answer sends a form back to its page. We are still on ours: the cookie is enough.
      redirect: 'manual',
    });
    return response.type === 'opaqueredirect' ? { ok: true } : await refusal(response);
  } catch {
    return OFFLINE;
  }
}
