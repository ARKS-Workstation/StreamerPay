import type { CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { Paragraph, PrimaryButton } from '../parts';
import { PlainText, previewOf } from '../plain-text';

export interface NoticeEmailProps {
  company: CompanyIdentity;
  origin?: string;
  /** Where the notice stands on their dashboard. */
  dashboardUrl: string;
  subject: string;
  /** The notice as it stands on the dashboard; an empty line starts a paragraph. */
  body: string;
  /** The hosts whose links become links; any other is text. */
  ourHosts: readonly string[];
}

/**
 * A notice about our terms or somebody's account (Creator Terms 26.1 (d), 34.6): its text, the one
 * button to the dashboard, where it stands too, and why it came whatever they have turned off. It
 * has no unsubscribe link, because nothing stops it.
 */
export function NoticeEmail({
  company,
  origin,
  dashboardUrl,
  subject,
  body,
  ourHosts,
}: NoticeEmailProps) {
  return (
    <BaseLayout
      subject={subject}
      preheader={previewOf(body)}
      company={company}
      {...(origin ? { origin } : {})}
    >
      <PlainText text={body} ourHosts={ourHosts} />
      <PrimaryButton href={dashboardUrl}>Open your dashboard</PrimaryButton>
      <Paragraph secondary>
        Notices about our terms and your account reach you even if you’ve unsubscribed.
      </Paragraph>
    </BaseLayout>
  );
}
