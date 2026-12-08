import type { CompanyIdentity } from '@sp/config';
import {
  Body,
  Container,
  Head,
  Hr,
  Html,
  Link,
  Preview,
  Section,
  Text,
} from '@react-email/components';
import type { ReactNode } from 'react';

export interface BaseLayoutProps {
  /** The inbox preview line, after the subject. */
  preheader?: string;
  /** Shown in every footer (plan 3.7). */
  company: CompanyIdentity;
  /**
   * The footer's unsubscribe link: required for commercial mail (the mailer refuses commercial mail
   * without it), and left out of a receipt or a sign-in code.
   */
  unsubscribeUrl?: string | null;
  children: ReactNode;
}

/**
 * The frame every email shares (plan 3.7): the message, then a footer with the company's legal
 * name and postal address and, for commercial mail, an unsubscribe link. Its look (design 10.1)
 * comes in M1a.9; this is the structure the rules depend on.
 */
export function BaseLayout({ preheader, company, unsubscribeUrl, children }: BaseLayoutProps) {
  return (
    <Html lang="en">
      <Head />
      {preheader ? <Preview>{preheader}</Preview> : null}
      <Body style={{ margin: 0, padding: 0, fontFamily: 'Arial, Helvetica, sans-serif' }}>
        <Container style={{ maxWidth: '600px', margin: '0 auto', padding: '24px' }}>
          <Section>{children}</Section>
          <Hr />
          <Section>
            <Text style={{ fontSize: '12px', lineHeight: '18px', margin: '0 0 8px' }}>
              {company.legalName}, {company.postalAddress}
            </Text>
            {unsubscribeUrl ? (
              <Text style={{ fontSize: '12px', lineHeight: '18px', margin: 0 }}>
                <Link href={unsubscribeUrl}>Unsubscribe</Link> from these emails.
              </Text>
            ) : null}
          </Section>
        </Container>
      </Body>
    </Html>
  );
}
