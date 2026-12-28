import { Button, Heading, Hr, Img, Link, Section, Text } from '@react-email/components';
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

/** The one figure that an email is about, in mono at 32px (design 10.2 Numbers). */
export function HeadlineFigure({ children }: { children: string }) {
  return (
    <Text
      className={cls.text}
      style={{
        margin: '0 0 16px',
        color: light.text,
        fontFamily: MONO,
        fontSize: '32px',
        lineHeight: '40px',
        fontWeight: 500,
      }}
    >
      {children}
    </Text>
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
          : // A link is broken where it has to be, and words between them.
            { ...type.small, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }),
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

/** A smaller heading inside an email, over a part that not everybody reads. */
export function Subtitle({ children }: { children: ReactNode }) {
  return (
    <Heading
      as="h2"
      className={cls.text}
      style={{
        ...type.body,
        margin: '24px 0 8px',
        color: light.text,
        fontFamily: SANS,
        fontWeight: 600,
      }}
    >
      {children}
    </Heading>
  );
}

/**
 * Small print, 14/20 in text-2; `indent` sets it in, as the points of a list, and `last` leaves the
 * room of a paragraph under it.
 */
export function SmallPrint({
  children,
  indent = false,
  last = false,
}: {
  children: ReactNode;
  indent?: boolean;
  last?: boolean;
}) {
  return (
    <Text
      className={cls.text2}
      style={{
        ...type.small,
        margin: last ? '0 0 16px' : '0 0 8px',
        ...(indent ? { paddingLeft: '16px' } : {}),
        color: light['text-2'],
        fontFamily: SANS,
      }}
    >
      {children}
    </Text>
  );
}

/** Which order an email is about, in mono (design 10.2): what a buyer quotes when they write to us. */
export function OrderId({ id }: { id: string }) {
  return (
    <SmallPrint last>
      Order ID
      <br />
      <span style={{ fontFamily: MONO }}>{id}</span>
    </SmallPrint>
  );
}

/** A line across the card, between what an email is about and what else belongs to it. */
export function Rule() {
  return (
    <Hr
      className={cls.rule}
      style={{ margin: '24px 0', border: 'none', borderTop: `1px solid ${light.border}` }}
    />
  );
}

export interface FigureRow {
  label: string;
  value: string;
  /** The line that the others add up to. */
  total?: boolean;
}

/**
 * Amounts line by line, as what something cost or what a payout is made of (design 10.2 Receipt and
 * Numbers): labels on the left, figures in mono on the right. The plain-text part shows it as a table too.
 */
export function Figures({ rows }: { rows: readonly FigureRow[] }) {
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      border={0}
      data-text-format="dataTable"
      style={{ width: '100%', margin: '0 0 16px', borderCollapse: 'collapse' }}
    >
      <tbody>
        {rows.map(({ label, value, total = false }) => {
          const cell = {
            ...type.body,
            padding: '8px 0',
            borderTop: `1px solid ${light.border}`,
            verticalAlign: 'top',
          } as const;
          return (
            <tr key={label}>
              <td
                className={`${total ? cls.text : cls.text2} ${cls.rule}`}
                style={{
                  ...cell,
                  paddingRight: '16px',
                  color: total ? light.text : light['text-2'],
                  fontFamily: SANS,
                  fontWeight: total ? 600 : 400,
                }}
              >
                {label}
              </td>
              <td
                className={`${cls.text} ${cls.rule}`}
                style={{
                  ...cell,
                  color: light.text,
                  fontFamily: MONO,
                  fontWeight: 500,
                  textAlign: 'right',
                }}
              >
                {value}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** A game's store picture (3:4), small. The words around it say what it shows (design 10.1). */
export function Capsule({ src, game }: { src: string; game: string }) {
  return (
    <Img
      src={src}
      alt={game}
      width={96}
      height={128}
      style={{ margin: '0 0 16px', borderRadius: '8px', objectFit: 'cover' }}
    />
  );
}

/**
 * A game's key art (16:9), as wide as the email (design 10.2 Launch), at the top of its card, whose
 * border and corners it leaves room for. The words below say what there is to know, and `alt` what it
 * shows.
 */
export function KeyArt({ src, alt }: { src: string; alt: string }) {
  return (
    <Img
      src={src}
      alt={alt}
      width={598}
      height={336}
      style={{ width: '100%', height: 'auto', borderRadius: '11px 11px 0 0' }}
    />
  );
}
