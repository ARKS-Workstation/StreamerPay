import type { CompanyIdentity } from '@sp/config';
import { BaseLayout, renderEmail } from '@sp/emails';
import { Text } from '@react-email/components';

import type { Mailer } from './email';
import { reportAlert } from './sentry';

/** What the notifier needs to know about an incident (`Incident` in @sp/db). */
export interface AlertIncident {
  id: string;
  key: string;
  title: string;
  detail: Record<string, unknown>;
  openedAt: Date;
}

export interface AlertEmailOptions {
  mailer: Mailer;
  company: CompanyIdentity;
  /** The live founders' addresses (`founderAlertRecipients` in @sp/db). */
  recipients: () => Promise<string[]>;
  /** Also report to Sentry, for its phone push (M0.36). On wherever Sentry started. */
  sentry?: boolean;
}

/**
 * The founder alert notifier (plan 3.8): an email to every founder on the transactional stream,
 * once per incident (its ID is in the idempotency key, so a retry never sends twice), and a Sentry
 * message grouped by the incident's key. Throws if no email could go out, so the incident stays
 * unnotified and is tried again.
 */
export function alertEmailNotifier(options: AlertEmailOptions) {
  return async (incident: AlertIncident): Promise<void> => {
    if (options.sentry) reportAlert(incident);
    const recipients = await options.recipients();
    if (recipients.length === 0) throw new Error('no founder to alert');
    const lines = Object.entries(incident.detail).map(
      ([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
    );
    const { html, text } = await renderEmail(
      <BaseLayout company={options.company} preheader={incident.title}>
        <Text>{incident.title}</Text>
        <Text>
          Since {incident.openedAt.toISOString()} (incident {incident.key}).
        </Text>
        {lines.map((line) => (
          <Text key={line}>{line}</Text>
        ))}
        <Text>You get one email per incident; the next comes if it clears and happens again.</Text>
      </BaseLayout>,
    );
    let sent = 0;
    for (const to of recipients) {
      const result = await options.mailer.send({
        stream: 'transactional',
        commercial: false,
        to,
        subject: `Alert: ${incident.title}`,
        html,
        text,
        idempotencyKey: `alert:${incident.id}:${to}`,
        tags: { kind: 'alert' },
      });
      if (result.status === 'sent') sent += 1;
    }
    if (sent === 0) throw new Error('no founder could be emailed');
  };
}
