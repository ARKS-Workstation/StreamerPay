import { Section } from '@react-email/components';
import type { CompanyIdentity } from '@sp/config';
import type { ReactNode } from 'react';

import { BaseLayout } from '../base-layout';
import { invitePitch } from '../invite';
import {
  Figures,
  HeadlineFigure,
  MonoBlock,
  Paragraph,
  PrimaryButton,
  Rule,
  Subtitle,
  Title,
  type FigureRow,
} from '../parts';

export interface NumbersEmailProps {
  company: CompanyIdentity;
  origin?: string;
  subject: string;
  preheader: string;
  title: string;
  /** What it is about, as one figure. */
  figure: string;
  paragraphs: readonly string[];
  /** What the figure is made of, or what belongs to it. */
  rows: readonly FigureRow[];
  /** What stands under the figures. */
  children?: ReactNode;
  button: { label: string; href: string };
  /** For a streamer whose invites are unlocked (plan 12.7): what to send, their link in it. */
  invite?: { message: string } | null;
  /** For a recap, which they can turn off. */
  unsubscribeUrl?: string;
}

/**
 * Numbers (design 10.2): what a streamer's money did, as one figure and the lines it is made of. Every
 * amount is the ledger's, never worked out here. It is not commercial mail, so but for the recap it has
 * no unsubscribe link; the invite that rides along asks for nothing but a message that the streamer
 * sends themselves.
 */
export function NumbersEmail({
  company,
  origin,
  subject,
  preheader,
  title,
  figure,
  paragraphs,
  rows,
  children,
  button,
  invite,
  unsubscribeUrl,
}: NumbersEmailProps) {
  return (
    <BaseLayout
      subject={subject}
      preheader={preheader}
      company={company}
      {...(origin ? { origin } : {})}
      {...(unsubscribeUrl ? { unsubscribeUrl } : {})}
    >
      <Title>{title}</Title>
      <HeadlineFigure>{figure}</HeadlineFigure>
      {paragraphs.map((text) => (
        <Paragraph key={text}>{text}</Paragraph>
      ))}
      {rows.length > 0 ? <Figures rows={rows} /> : null}
      {children ? <Section style={{ margin: '0 0 16px' }}>{children}</Section> : null}
      <PrimaryButton href={button.href}>{button.label}</PrimaryButton>
      {invite ? (
        <>
          <Rule />
          <Subtitle>Know a streamer who’d like this?</Subtitle>
          <Paragraph>{invitePitch()}</Paragraph>
          <Paragraph>Here’s a message to send them. Your invite link is in it.</Paragraph>
          <MonoBlock>{invite.message}</MonoBlock>
        </>
      ) : null}
    </BaseLayout>
  );
}
