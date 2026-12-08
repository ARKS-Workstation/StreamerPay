import { render } from '@react-email/render';
import type { ReactElement } from 'react';

/** An email ready to send: the HTML part and the plain-text part every email carries. */
export interface RenderedEmail {
  html: string;
  text: string;
}

/**
 * Renders a template to its HTML and plain-text parts. The plain text starts at the message: the
 * hidden preheader leaves only padding there.
 */
export async function renderEmail(element: ReactElement): Promise<RenderedEmail> {
  const [html, text] = await Promise.all([render(element), render(element, { plainText: true })]);
  return { html, text: text.trim() };
}
