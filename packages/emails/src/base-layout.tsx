import type { CompanyIdentity } from '@sp/config';
import { Container, Font, Head, Html, Link, Preview, Section, Text } from '@react-email/components';
import type { ReactNode } from 'react';

import {
  cls,
  EMAIL_FONT_FILES,
  emailFontUrl,
  FRAMED_CSS,
  headCss,
  light,
  SANS,
  type,
} from './styles';

export interface BaseLayoutProps {
  /** The subject line, also the document's title (webmail and screen readers read it). */
  subject: string;
  /** The inbox preview line: one sentence that adds to the subject (design 10.1). */
  preheader: string;
  /** Shown in every footer (plan 3.7). */
  company: CompanyIdentity;
  /**
   * PUBLIC_ORIGIN, where the web app serves the email fonts. Without it the email names the
   * families and the client's own fonts carry it.
   */
  origin?: string;
  /**
   * The footer's unsubscribe link: required for commercial mail (the mailer refuses commercial mail
   * without it), and left out of a receipt or a sign-in code.
   */
  unsubscribeUrl?: string | null;
  /** A picture that fills the top of the card, from edge to edge (design 10.2 Launch). */
  above?: ReactNode;
  children: ReactNode;
}

const CARD = {
  border: `1px solid ${light.border}`,
  borderRadius: '12px',
  backgroundColor: light['surface-1'],
} as const;

/**
 * The frame every email shares (design 10.1, plan 3.7): a 600px single column on the outer
 * background, the wordmark (live text after the pixel, a table cell rather than an image, so it
 * shows with images off), the message on a white card, then the footer with the company's legal
 * name and postal address and, for commercial mail, an unsubscribe link. Light by default, with a
 * dark block for clients that honour it; no image, script or tracking pixel anywhere.
 */
export function BaseLayout({
  subject,
  preheader,
  company,
  origin,
  unsubscribeUrl,
  above,
  children,
}: BaseLayoutProps) {
  return (
    <Html lang="en" dir="ltr">
      <Head>
        <title>{subject}</title>
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <Font
          fontFamily="Familjen Grotesk"
          fallbackFontFamily={['Helvetica', 'Arial', 'sans-serif']}
          fontWeight={400}
          {...(origin
            ? {
                webFont: {
                  url: emailFontUrl(origin, EMAIL_FONT_FILES.sans400),
                  format: 'truetype',
                },
              }
            : {})}
        />
        <Font
          fontFamily="Familjen Grotesk"
          fallbackFontFamily={['Helvetica', 'Arial', 'sans-serif']}
          fontWeight={600}
          {...(origin
            ? {
                webFont: {
                  url: emailFontUrl(origin, EMAIL_FONT_FILES.sans600),
                  format: 'truetype',
                },
              }
            : {})}
        />
        <style>{above ? headCss(origin) + FRAMED_CSS : headCss(origin)}</style>
      </Head>
      <Preview>{preheader}</Preview>
      {/*
        Our own body and outer table, not React Email's Body: it copies the background onto a
        cell of its own, where the dark block cannot reach it.
      */}
      <body
        className={cls.outer}
        style={{ margin: 0, padding: 0, backgroundColor: light.bg, fontFamily: SANS }}
      >
        <Section
          className={cls.outer}
          style={{ padding: '32px 0', backgroundColor: light.bg, fontFamily: SANS }}
        >
          <Container style={{ width: '100%', maxWidth: '600px', margin: '0 auto' }}>
            <Section style={{ padding: '0 24px 16px' }}>
              <table role="presentation" cellPadding={0} cellSpacing={0} border={0}>
                <tbody>
                  <tr>
                    <td aria-hidden="true" style={{ verticalAlign: 'middle' }}>
                      {/* The pixel in a table of its own, so the row's text height can't stretch it. */}
                      <table role="presentation" cellPadding={0} cellSpacing={0} border={0}>
                        <tbody>
                          <tr>
                            <td
                              style={{
                                width: '12px',
                                height: '12px',
                                backgroundColor: light.accent,
                                fontSize: '1px',
                                lineHeight: '1px',
                              }}
                            >
                              &nbsp;
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </td>
                    <td
                      className={cls.wordmark}
                      style={{
                        paddingLeft: '6px',
                        color: light.text,
                        fontFamily: SANS,
                        fontSize: '18px',
                        fontWeight: 700,
                        lineHeight: '24px',
                        letterSpacing: '-0.01em',
                      }}
                    >
                      StreamerPay
                    </td>
                  </tr>
                </tbody>
              </table>
            </Section>
            {above ? (
              <Section className={`${cls.card} ${cls.framed}`} style={CARD}>
                {above}
                <Section className={cls.beneath} style={{ padding: '24px 32px 32px' }}>
                  {children}
                </Section>
              </Section>
            ) : (
              <Section className={cls.card} style={{ padding: '32px', ...CARD }}>
                {children}
              </Section>
            )}
            <Section style={{ padding: '24px' }}>
              <Text
                className={cls.footer}
                style={{
                  ...type.small,
                  margin: '0 0 8px',
                  color: light['text-3'],
                  fontFamily: SANS,
                }}
              >
                {company.legalName}, {company.postalAddress}
              </Text>
              {unsubscribeUrl ? (
                <Text
                  className={cls.footer}
                  style={{ ...type.small, margin: 0, color: light['text-3'], fontFamily: SANS }}
                >
                  <Link
                    href={unsubscribeUrl}
                    className={cls.footer}
                    style={{ color: light['text-3'], textDecoration: 'underline' }}
                  >
                    Unsubscribe
                  </Link>{' '}
                  from these emails.
                </Text>
              ) : null}
            </Section>
          </Container>
        </Section>
      </body>
    </Html>
  );
}
