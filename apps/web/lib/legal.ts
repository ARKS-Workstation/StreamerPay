import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { terms, type SiteCompany } from '@sp/config';
import {
  creatorPagePath,
  disclosureLines,
  GAME_LICENCE_PATH,
  WITHDRAWAL_PATH,
  type DisclosureLines,
} from '@sp/domain';
import { formatShare } from '@sp/emails';

import { webCompany, webPublicOrigin } from './env';
import {
  linkReferences,
  parseLegalDocument,
  type LegalDocument,
  type LegalPlace,
} from './legal-document';

/**
 * The legal and company texts (plan 9.1, 17.2; tasks M1a.28, M2.38): each is a file in
 * `content/legal/`, shown at its own address with its version, its date and, until the owners'
 * lawyer has approved it, a DRAFT banner.
 */
export const LEGAL_PLACES = {
  creator: { path: '/terms/creator', title: 'Creator Terms' },
  buyer: { path: '/terms/buyer', title: 'Buyer Terms' },
  eula: { path: GAME_LICENCE_PATH, title: 'Game Licence' },
  'refund-policy': { path: '/refund-policy', title: 'Refund Policy' },
  withdrawal: { path: WITHDRAWAL_PATH, title: 'Withdrawal Wording' },
  privacy: { path: '/privacy', title: 'Privacy Policy' },
  cookies: { path: '/cookies', title: 'Cookie and Device Notice' },
  disclosure: { path: '/disclosure', title: 'Disclosure guidelines' },
  about: { path: '/about', title: 'About StreamerPay' },
  contact: { path: '/contact', title: 'Contact' },
} as const satisfies Record<string, LegalPlace>;

export type LegalName = keyof typeof LEGAL_PLACES;

export const LEGAL_NAMES = Object.keys(LEGAL_PLACES) as LegalName[];

/** The terms and policies `/terms` lists; the other texts have a link of their own in the footer. */
export const POLICIES: readonly LegalName[] = [
  'creator',
  'buyer',
  'refund-policy',
  'withdrawal',
  'eula',
  'privacy',
  'cookies',
];

/** `content/<name>`, from the app's folder (the server, the build) or the repository's (tests). */
export function contentDirectory(name: 'legal' | 'help'): string {
  let folder = process.cwd();
  for (;;) {
    const found = join(folder, 'content', name);
    if (existsSync(found)) return found;
    const parent = dirname(folder);
    if (parent === folder) throw new Error(`content/${name} is not with the web app`);
    folder = parent;
  }
}

function readAll(): Record<LegalName, LegalDocument> {
  const folder = contentDirectory('legal');
  const documents = Object.fromEntries(
    LEGAL_NAMES.map((name) => {
      const file = `${name}.md`;
      const document = parseLegalDocument(file, readFileSync(join(folder, file), 'utf8'));
      const { title } = LEGAL_PLACES[name];
      if (document.document !== name || document.title !== title) {
        throw new Error(`${file} should say document: ${name} and title: ${title}`);
      }
      return [name, document];
    }),
  ) as Record<LegalName, LegalDocument>;
  return linkReferences(documents, LEGAL_PLACES);
}

let texts: Record<LegalName, LegalDocument> | undefined;

/** Every text, read once; in development, read again on each request so an edit shows at once. */
export function legalTexts(): Record<LegalName, LegalDocument> {
  if (process.env.NODE_ENV !== 'production') return readAll();
  texts ??= readAll();
  return texts;
}

export const legalText = (name: LegalName): LegalDocument => legalTexts()[name];

/** What a slot is called where its value is not known yet: "[registration number]". */
const SLOT_LABEL = {
  'company.legal_name': 'company name',
  'company.postal_address': 'postal address',
  'company.contact_email': 'contact email',
  'company.privacy_email': 'privacy email',
  'company.country': 'country',
  'company.registration_number': 'registration number',
  'company.vat_id': 'VAT or tax number',
  'company.governing_law': 'country whose law applies',
  'company.courts': 'courts',
  'site.origin': 'website',
  effective_date: 'start date',
} as const;

type SlotName = keyof typeof SLOT_LABEL;

/** A creator's code and the name in their page's address, as the lines to paste need them. */
export interface CodeAndPage {
  code: string;
  handle: string;
}

export type SlotValue =
  | { kind: 'text'; value: string }
  | { kind: 'link'; value: string; href: string }
  /** A line to paste somewhere else. */
  | { kind: 'paste'; value: string; label: string }
  /** Not known yet: the page shows a marked blank with this label. */
  | { kind: 'blank'; label: string };

/** A day as the texts write it, "31 January 2027". */
export const writtenDay = (day: string): string =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${day}T00:00:00Z`),
  );

/**
 * What stands in the lines for a reader whose code we do not know. No code or page can be called
 * this (neither has a hyphen), so a line pasted as it is never sends a sale to someone else.
 */
const ANY_CREATOR: CodeAndPage = { code: 'YOUR-CODE', handle: 'your-code' };

/** The lines to paste in the disclosure guidelines, with the code of the creator who reads them. */
function lineSlots(origin: string, reader: CodeAndPage | null): ReadonlyMap<string, SlotValue> {
  const { code, handle } = reader ?? ANY_CREATOR;
  const lines = disclosureLines({
    code,
    link: `${origin}${creatorPagePath(handle)}`,
    shares: {
      commission: formatShare(terms.creator_bps),
      referral: formatShare(terms.referral_bps),
    },
  });
  const note = reader
    ? 'Your code and the link to your page are already in these lines.'
    : `Where these lines say ${code}, put your own. When you are signed in, your code and link are there already.`;
  /** By what its Copy button says it copies. */
  const labels: Record<keyof DisclosureLines, string> = {
    commission: 'the line for a game you bought',
    free: 'the line for a free copy',
    invite: 'the line for your invite link',
    title: 'the end of a title',
    panel: 'the text for a panel',
    chat: 'the chat message',
    description: 'the text for a description',
  };
  return new Map<string, SlotValue>([
    ['line.note', { kind: 'text', value: note }],
    ...(Object.keys(lines) as (keyof DisclosureLines)[]).map(
      (line) =>
        [`line.${line}`, { kind: 'paste', value: lines[line], label: labels[line] }] as const,
    ),
  ]);
}

/**
 * Fills a text's slots from the company's settings, the site's address and its start date, and
 * the lines to paste with the code of the creator who reads them.
 */
export function slotValues(
  effective: string | null,
  company: SiteCompany = webCompany(),
  origin: string = webPublicOrigin(),
  reader: CodeAndPage | null = null,
): (name: string) => SlotValue {
  const values: Record<SlotName, string | null> = {
    'company.legal_name': company.legalName,
    'company.postal_address': company.postalAddress,
    'company.contact_email': company.contactEmail,
    'company.privacy_email': company.privacyEmail,
    'company.country': company.country,
    'company.registration_number': company.registrationNumber,
    'company.vat_id': company.vatId,
    'company.governing_law': company.governingLaw,
    'company.courts': company.courts,
    'site.origin': origin,
    effective_date: effective === null ? null : writtenDay(effective),
  };
  const lines = lineSlots(origin, reader);
  return (name) => {
    const line = lines.get(name);
    if (line) return line;
    if (!(name in SLOT_LABEL)) throw new Error(`no slot is called ${name}`);
    const slot = name as SlotName;
    const value = values[slot];
    if (value === null) return { kind: 'blank', label: SLOT_LABEL[slot] };
    if (slot.endsWith('_email')) return { kind: 'link', value, href: `mailto:${value}` };
    if (slot === 'site.origin') return { kind: 'link', value, href: '/' };
    return { kind: 'text', value };
  };
}

/**
 * Checked when the server starts: every text is there and reads, every reference and slot is
 * real, and in production a final text has no blank left in it. Returns the texts still drafts.
 */
export function checkLegalTexts(
  appEnv: string,
  company: SiteCompany = webCompany(),
  documents: Record<LegalName, LegalDocument> = legalTexts(),
): LegalName[] {
  for (const name of LEGAL_NAMES) {
    const document = documents[name];
    const fill = slotValues(document.effective, company, 'https://streamerpay.example');
    const blanks = document.slots.map(fill).flatMap((v) => (v.kind === 'blank' ? [v.label] : []));
    if (document.status === 'final' && blanks.length > 0 && appEnv === 'production') {
      throw new Error(`${name}.md is final but still needs: ${blanks.join(', ')}`);
    }
  }
  return LEGAL_NAMES.filter((name) => documents[name].status === 'draft');
}
