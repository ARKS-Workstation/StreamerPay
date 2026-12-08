import { describe, expect, it } from 'vitest';

import type { MessageTemplate } from './messages';
import { checkTemplates, MESSAGE_TEMPLATES } from './templates';

const render: MessageTemplate['render'] = async () => ({ subject: 's', html: 'h', text: 't' });

describe('message templates (plan 4.1)', () => {
  it('passes the start-up check', () => {
    expect(() => checkTemplates(MESSAGE_TEMPLATES)).not.toThrow();
  });

  it('refuses an ID messages.template_id cannot hold, and a kind that is never queued', () => {
    expect(() => checkTemplates({ 'E1.Note': { kind: 'lead', render } })).toThrow(
      'template ID E1.Note is not lowercase a-z0-9_.-',
    );
    expect(() => checkTemplates({ 'alert.founder': { kind: 'founder_alert', render } })).toThrow(
      'template alert.founder renders founder_alert, which is never queued',
    );
    expect(() =>
      checkTemplates({
        'e1.note': { kind: 'lead', render },
        'payout.sent': { kind: 'payout_notice', render },
      }),
    ).not.toThrow();
  });
});
