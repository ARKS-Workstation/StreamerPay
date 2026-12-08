import { createHash } from 'node:crypto';

import type { CompanyIdentity } from '@sp/config';
import { BaseLayout, Paragraph, renderEmail } from '@sp/emails';

import { EmailTransportError, type Mailer } from './email';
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
 * message grouped by the incident's key. Throws, so the incident stays unnotified and is tried
 * again, while any founder failed for a reason that may pass, or if nobody was reached.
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
      <BaseLayout
        company={options.company}
        subject={`Alert: ${incident.title}`}
        preheader={incident.title}
      >
        <Paragraph>{incident.title}</Paragraph>
        <Paragraph>
          Since {incident.openedAt.toISOString()} (incident {incident.key}).
        </Paragraph>
        {lines.map((line) => (
          <Paragraph key={line}>{line}</Paragraph>
        ))}
        <Paragraph secondary>
          You get one email per incident; the next comes if it clears and happens again.
        </Paragraph>
      </BaseLayout>,
    );
    // Every founder is tried, whatever happens to the others. Each email's key names the incident
    // and a hash of the address (keys are ASCII), and its body is fixed for the incident, so a
    // retry re-sends nothing a founder already has.
    let delivered = 0;
    const retryable: unknown[] = [];
    for (const to of recipients) {
      const recipient = createHash('sha256').update(to.toLowerCase()).digest('hex').slice(0, 16);
      try {
        const result = await options.mailer.send({
          stream: 'transactional',
          commercial: false,
          to,
          subject: `Alert: ${incident.title}`,
          html,
          text,
          idempotencyKey: `alert:${incident.id}:${recipient}`,
          tags: { kind: 'alert' },
        });
        if (result.status === 'sent') delivered += 1;
      } catch (error) {
        // The key was already used for this founder: they have it (an older render of it).
        if (error instanceof EmailTransportError && error.status === 409 && !error.retryable) {
          delivered += 1;
        } else if (error instanceof EmailTransportError && error.retryable) {
          retryable.push(error);
        }
        // Anything else (an address the mailer refuses) is that founder's alone, and permanent.
      }
    }
    // Tried again later while any founder might still be reached, or if nobody was.
    if (retryable.length > 0) {
      throw new AggregateError(retryable, 'some founders could not be emailed yet');
    }
    if (delivered === 0) throw new Error('no founder could be emailed');
  };
}
