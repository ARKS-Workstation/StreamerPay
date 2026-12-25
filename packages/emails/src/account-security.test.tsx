import { describe, expect, it } from 'vitest';

import { cameBack } from './account-security';
import { payoutDetailsConfirmation } from './payout-details';
import { renderEmail } from './render';
import { SAMPLE_COMPANY } from './samples';
import { ConfirmEmail } from './templates/confirm';

const about = {
  company: SAMPLE_COMPANY,
  origin: 'https://streamerpay.example',
  email: 'maya@example.com',
};
const read = async (props: Parameters<typeof ConfirmEmail>[0]) =>
  renderEmail(<ConfirmEmail {...props} />);

describe('what the owner of an account hears in case it was not them (plan 13)', () => {
  const confirmUrl = 'https://streamerpay.example/dashboard/settings/payout-details?t=token';
  const details = { ...about, ending: '4821', confirmUrl };

  it('that a bank account was given, whose first link works until they count without it', async () => {
    const first = payoutDetailsConfirmation({ ...details, first: true, sameAccount: false });
    expect(first.subject).toBe('Confirm your bank details');
    const { text } = await read(first);
    expect(text).toContain('from maya@example.com');
    expect(text).toContain('•••• 4821');
    expect(text).toContain('If you don’t, we use it 7 days after this email.');
    expect(text).toContain('The link works until then.');
    expect(text).not.toMatch(/24 hours|change your bank details/);
    expect(text).toContain(confirmUrl);
  });

  it('that another one takes its place, or that it is the same with something put right', async () => {
    const other = await read(
      payoutDetailsConfirmation({ ...details, first: false, sameAccount: false }),
    );
    expect(other.text).toContain('It’s another account than the one we pay to now.');
    expect(other.text).toContain('The link works for 24 hours.');
    const same = await read(
      payoutDetailsConfirmation({ ...details, first: false, sameAccount: true }),
    );
    expect(same.text).toContain('It’s the account we pay to now, with another name');
    expect(same.text).not.toContain('New account');
  });

  // Whoever did it may be signed in to the dashboard as well, so this does not send the owner there.
  it('that theirs came back on another address, with nothing to press', async () => {
    const { html, text } = await read(cameBack(about));
    expect(text).toContain('our emails go there from now on, and not to maya@example.com');
    expect(html).not.toContain('class="sp-button"');
    expect(html).not.toContain('/dashboard');
  });

  it('asks for a reply in each', async () => {
    for (const props of [
      payoutDetailsConfirmation({ ...details, first: true, sameAccount: false }),
      payoutDetailsConfirmation({ ...details, first: false, sameAccount: false }),
      cameBack(about),
    ]) {
      const { text } = await read(props);
      expect(text).toMatch(/If this wasn['’]t you, reply to this email right away\./);
    }
  });
});
