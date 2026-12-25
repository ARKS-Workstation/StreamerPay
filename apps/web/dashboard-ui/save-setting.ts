import { NEW_ADDRESS_PATH, PAYOUT_DETAILS_PATH } from '@sp/domain/links';

import type { SettingChange } from '../lib/dashboard-settings';

export interface Refusal {
  ok: false;
  code: string;
  message: string;
}

export type Saved = { ok: true } | Refusal;

const OFFLINE: Refusal = {
  ok: false,
  code: 'offline',
  message: 'We couldn’t reach StreamerPay. Try again.',
};

/** Why the server refused, from its error answer. */
async function refusal(response: Response): Promise<Refusal> {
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

/** What a creator typed about the account they are paid to: the fields that belong to its kind. */
export interface TypedPayoutDetails {
  name: string;
  country: string;
  bank: { kind: string } & Record<string, string>;
}

/** Whether the link that is on its way is for their first details, which count without it in the end. */
export type GivenDetailsOutcome = 'first_link_sent' | 'link_sent';

/** Gives us the bank account they are paid to. */
export async function givePayoutDetails(
  details: TypedPayoutDetails,
): Promise<{ ok: true; outcome: GivenDetailsOutcome } | Refusal> {
  try {
    const response = await fetch(`${PAYOUT_DETAILS_PATH}/save`, {
      ...POST,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(details),
    });
    if (!response.ok) return await refusal(response);
    return { ok: true, ...((await response.json()) as { outcome: GivenDetailsOutcome }) };
  } catch {
    return OFFLINE;
  }
}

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
