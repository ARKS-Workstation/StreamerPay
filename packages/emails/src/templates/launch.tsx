import type { CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { KeyArt, Paragraph, PrimaryButton, Title } from '../parts';

/** A picture of ours at its public address, and what it shows. */
export interface EmailPicture {
  url: string;
  alt: string;
}

/** Pixels: twice the width at which an email shows a picture, for sharp screens. */
const PICTURE_WIDTH = 1200;

/**
 * Where an email finds a game's key art, from its address in the `assets` bucket: the site makes it
 * smaller, since the art itself is many times too large for an email.
 */
export function emailPictureUrl(origin: string, asset: string): string {
  const query = new URLSearchParams({ url: asset, w: String(PICTURE_WIDTH), q: '75' });
  return `${origin}/_next/image?${query.toString()}`;
}

export interface LaunchEmailProps {
  company: CompanyIdentity;
  origin?: string;
  subject: string;
  preheader: string;
  /** The game's name. */
  game: string;
  /** Its key art; null while it has none. */
  keyArt: EmailPicture | null;
  /** One (design 10.2). */
  paragraph: string;
  /** "Get the playtest build" in an invitation, "Get it with code MAYA" in the launch email. */
  button: { label: string; href: string };
  /** News about a game is commercial mail (plan 3.7). */
  unsubscribeUrl: string;
}

/**
 * Launch (design 10.2): news about one game, for the notify-me launch email and for creators in a
 * playtest. Its key art as wide as the email, its name, one paragraph and one button. The words say
 * it all, so nothing is lost where the picture does not load.
 */
export function LaunchEmail({
  company,
  origin,
  subject,
  preheader,
  game,
  keyArt,
  paragraph,
  button,
  unsubscribeUrl,
}: LaunchEmailProps) {
  return (
    <BaseLayout
      subject={subject}
      preheader={preheader}
      company={company}
      unsubscribeUrl={unsubscribeUrl}
      {...(origin ? { origin } : {})}
      {...(keyArt ? { above: <KeyArt src={keyArt.url} alt={keyArt.alt} /> } : {})}
    >
      <Title>{game}</Title>
      <Paragraph>{paragraph}</Paragraph>
      <PrimaryButton href={button.href}>{button.label}</PrimaryButton>
    </BaseLayout>
  );
}
