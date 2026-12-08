import { Button, Heading, Link, Section, Text } from '@react-email/components';
import type { ReactNode } from 'react';

import { cls, light, MONO, SANS, type } from './styles';

/**
 * The pieces every template is built from (design 10.1), each with its light look inline and a
 * class the head's dark block can swap. Templates use these, not raw styles.
 */

/** The email's one `h1`: 24/32, 600. */
export function Title({ children }: { children: ReactNode }) {
  return (
    <Heading
      as="h1"
      className={cls.text}
      style={{ ...type.h1, margin: '0 0 16px', color: light.text, fontFamily: SANS }}
    >
      {children}
    </Heading>
  );
}

/** A paragraph: body 16/24 in the text colour, or `secondary` in text-2. */
export function Paragraph({
  children,
  secondary = false,
}: {
  children: ReactNode;
  secondary?: boolean;
}) {
  return (
    <Text
      className={secondary ? cls.text2 : cls.text}
      style={{
        ...type.body,
        margin: '0 0 16px',
        color: secondary ? light['text-2'] : light.text,
        fontFamily: SANS,
      }}
    >
      {children}
    </Text>
  );
}

/** An inline link: link colour, underlined (design 10.1). */
export function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      className={cls.link}
      style={{ color: light.link, textDecoration: 'underline' }}
    >
      {children}
    </Link>
  );
}

/**
 * The one primary button (design 10.1): React Email's bulletproof button, 48px tall (its label
 * line is 120% of 16px, 19.2px, so 13.4px above and below and the 1px border), the accent fill
 * with its edge, dark text at 16px 600, radius 8; full width on a phone. It keeps its colours in
 * the dark theme, as the site's Buy button does.
 */
export function PrimaryButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Section style={{ margin: '8px 0 16px' }}>
      <Button
        href={href}
        className={cls.button}
        style={{
          display: 'inline-block',
          padding: '13.4px 24px',
          border: `1px solid ${light['accent-edge']}`,
          borderRadius: '8px',
          backgroundColor: light.accent,
          color: light['on-accent'],
          fontFamily: SANS,
          fontSize: '16px',
          fontWeight: 600,
          textDecoration: 'none',
        }}
      >
        {children}
      </Button>
    </Section>
  );
}

/**
 * Text set apart in mono on surface-2: a block to paste (the Note's link fix) or the sign-in code
 * (`code`: 32px with 0.3em tracking, design 10.2 Code).
 */
export function MonoBlock({ children, code = false }: { children: ReactNode; code?: boolean }) {
  return (
    <Text
      className={cls.surface2}
      style={{
        margin: '0 0 16px',
        padding: code ? '16px 24px' : '12px 16px',
        borderRadius: '8px',
        backgroundColor: light['surface-2'],
        color: light.text,
        fontFamily: MONO,
        ...(code
          ? { fontSize: '32px', lineHeight: '40px', fontWeight: 500, letterSpacing: '0.3em' }
          : { ...type.small, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }),
      }}
    >
      {children}
    </Text>
  );
}

/** Label and value rows (Confirm): the label in text-2, the value in mono where it is a code. */
export function Details({ rows }: { rows: readonly { label: string; value: string }[] }) {
  return (
    <Section style={{ margin: '0 0 16px' }}>
      {rows.map((row) => (
        <Text
          key={row.label}
          className={cls.text}
          style={{ ...type.body, margin: '0 0 4px', color: light.text, fontFamily: SANS }}
        >
          <span className={cls.text2} style={{ color: light['text-2'] }}>
            {row.label}:
          </span>{' '}
          <span style={{ fontFamily: MONO }}>{row.value}</span>
        </Text>
      ))}
    </Section>
  );
}
