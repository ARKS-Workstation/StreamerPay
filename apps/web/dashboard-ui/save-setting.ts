import type { SettingChange } from '../lib/dashboard-settings';

export type Saved = { ok: true } | { ok: false; code: string; message: string };

/** Saves one of the creator's dashboard settings; says what went wrong when it did not. */
export async function saveSetting(change: SettingChange): Promise<Saved> {
  try {
    const response = await fetch('/dashboard/settings/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
      credentials: 'same-origin',
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    return {
      ok: false,
      code: body?.error?.code ?? 'failed',
      message: body?.error?.message ?? 'That didn’t work. Try again.',
    };
  } catch {
    return { ok: false, code: 'offline', message: 'We couldn’t reach StreamerPay. Try again.' };
  }
}
