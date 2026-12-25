/**
 * Reads the texts in `content/legal/` (plan 9.1, §17.2): Markdown with a few lines of settings on
 * top, written so a lawyer can edit it. It allows only what these texts need, and refuses the
 * rest by file and line, so an edit that would show wrongly fails a test instead. The help pages
 * (`help.ts`) are read the same way, with two kinds of line more: steps ("1. Open your library"),
 * and the words that people look for a section by (`> [SEARCH] crash, freeze`).
 *
 * - `## 7. Title` and `### Title` headings
 * - `**7.2** Text` numbered clauses, which must sit in their own section and be in order
 * - `- (a) Text` or `- Text` list items, plain paragraphs, and tables
 * - `**bold**`, `[words](/path)` links, and plain https addresses
 * - `{{company.legal_name}}` slots, filled from the settings
 * - `> [LAWYER] …` and `> [OWNERS] …` questions for reviewers, which the site leaves out
 *
 * Words like "clause 7.2", "section 9 of the Privacy Policy" and "the Privacy Policy (section 9)"
 * become links to that place, and a reference to one that is not there is refused too
 * (`linkReferences`).
 */

export type Inline =
  | { kind: 'text'; text: string; strong: boolean }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'slot'; name: string; strong: boolean };

export type Block =
  | { kind: 'clause'; number: string; id: string; text: Inline[] }
  | { kind: 'paragraph'; text: Inline[] }
  | { kind: 'heading'; title: Inline[] }
  | { kind: 'list'; items: { mark: string | null; text: Inline[] }[] }
  /** Things to do one after the other. In the help pages only. */
  | { kind: 'steps'; items: Inline[][] }
  | { kind: 'table'; head: Inline[][]; rows: Inline[][][] };

export interface Section {
  /** `s7` for a numbered section, else made from its title. */
  id: string;
  number: string | null;
  title: string;
  blocks: Block[];
  /** The other words that people look for it by. In the help pages only. */
  search?: string;
}

export interface ReviewNote {
  for: 'lawyer' | 'owners';
  text: string;
  /** The clause or section it follows ("7.2"), or null at the top. */
  about: string | null;
  line: number;
}

/** What stands in a file under its settings. */
export interface TextBody {
  /** What stands before the first section. */
  intro: Block[];
  sections: Section[];
  notes: ReviewNote[];
  /** Every slot the public text uses, once each. */
  slots: string[];
}

export interface LegalDocument extends TextBody {
  document: string;
  title: string;
  version: string;
  status: 'draft' | 'final';
  /** The day it was last changed, `YYYY-MM-DD`. */
  updated: string;
  /** The day it starts to apply; a final text needs one. */
  effective: string | null;
  summary: string;
}

export class LegalDocumentError extends Error {
  constructor(file: string, line: number, message: string) {
    super(`${file}:${line}: ${message}`);
    this.name = 'LegalDocumentError';
  }
}

const SETTINGS = ['document', 'title', 'version', 'status', 'updated', 'summary'] as const;
/** A version goes into every "I agree" and announcement, so it is one short word. */
const VERSION = /^[A-Za-z0-9.-]{1,50}$/;

/** A day that there is: February 31 reads like one, and would start in March. */
function isDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day);
}

/** Straight quotes as they are typed, curly ones as they are read (design 4.4). */
export function curly(text: string, before = ''): string {
  let out = '';
  for (const char of text) {
    const last = out.at(-1) ?? before.at(-1) ?? ' ';
    const opens = /[\s([{–—/“‘]/.test(last);
    if (char === '"') out += opens ? '“' : '”';
    else if (char === "'") out += opens ? '‘' : '’';
    else out += char;
  }
  return out;
}

const HREF = /^(?:\/[a-z0-9/#-]*|https:\/\/[^\s()]+|mailto:[^\s()]+)$/;

/** Bold, links, addresses and slots in a line of text. */
export function parseInline(raw: string, fail: (message: string) => never): Inline[] {
  const out: Inline[] = [];
  let strong = false;
  let last = '';
  const text = (value: string) => {
    if (value === '') return;
    const shown = curly(value, last);
    out.push({ kind: 'text', text: shown, strong });
    last = shown;
  };
  const token = /\*\*|\{\{([^}]*)\}\}|\[([^\]]+)\]\(([^)]*)\)|https:\/\/[^\s)|]+[^\s)|.,;:]/g;
  let at = 0;
  for (const match of raw.matchAll(token)) {
    text(raw.slice(at, match.index));
    at = match.index + match[0].length;
    if (match[0] === '**') {
      strong = !strong;
    } else if (match[1] !== undefined) {
      if (!/^[a-z_]+(?:\.[a-z_]+)?$/.test(match[1])) fail(`not a slot: ${match[0]}`);
      out.push({ kind: 'slot', name: match[1], strong });
      last = 'x';
    } else if (match[2] !== undefined) {
      const href = match[3] ?? '';
      if (!HREF.test(href)) fail(`a link goes to a page of ours or an https address: ${href}`);
      out.push({ kind: 'link', text: curly(match[2], last), href });
      last = 'x';
    } else {
      out.push({ kind: 'link', text: match[0], href: match[0] });
      last = 'x';
    }
  }
  text(raw.slice(at));
  if (strong) fail('a ** is not closed');
  if (
    /[{}]{2}|\*|`|!\[|<[a-z/]/i.test(out.map((i) => (i.kind === 'text' ? i.text : '')).join(''))
  ) {
    fail('only bold, links and slots are allowed inside a line');
  }
  return out;
}

const cells = (line: string): string[] =>
  line
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());

const slug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** The lines of a file, wherever it was written. */
export const linesOf = (source: string): string[] => source.replace(/\r\n/g, '\n').split('\n');

/** The settings at the top, `key: value` a line, with or without quotes around the value. */
export function readSettings(
  file: string,
  lines: readonly string[],
  needed: readonly string[],
): { settings: Map<string, string>; end: number } {
  if (lines[0] !== '---') throw new LegalDocumentError(file, 1, 'starts with --- and its settings');
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new LegalDocumentError(file, 1, 'its settings end with ---');
  const settings = new Map<string, string>();
  for (let i = 1; i < end; i += 1) {
    const match = /^([a-z_]+): (.+)$/.exec(lines[i] ?? '');
    if (!match) throw new LegalDocumentError(file, i + 1, 'a setting is written `name: value`');
    const value = (match[2] ?? '').trim();
    settings.set(match[1] ?? '', /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value);
  }
  for (const name of needed) {
    if (!settings.get(name)) throw new LegalDocumentError(file, 1, `needs the setting ${name}`);
  }
  return { settings, end };
}

export function parseLegalDocument(file: string, source: string): LegalDocument {
  const lines = linesOf(source);
  const { settings, end } = readSettings(file, lines, SETTINGS);
  const status = settings.get('status') ?? '';
  const updated = settings.get('updated') ?? '';
  const effective = settings.get('effective') ?? null;
  if (status !== 'draft' && status !== 'final') {
    throw new LegalDocumentError(file, 1, 'status is draft or final');
  }
  if (!VERSION.test(settings.get('version') ?? '')) {
    throw new LegalDocumentError(file, 1, 'a version is letters, digits, dots and hyphens');
  }
  if (!isDay(updated) || (effective !== null && !isDay(effective))) {
    throw new LegalDocumentError(file, 1, 'a day is written 2027-01-31');
  }
  if (status === 'final' && effective === null) {
    throw new LegalDocumentError(file, 1, 'a final text needs the setting effective');
  }
  return {
    document: settings.get('document') ?? '',
    title: settings.get('title') ?? '',
    version: settings.get('version') ?? '',
    status,
    updated,
    effective,
    summary: curly(settings.get('summary') ?? ''),
    ...readText(file, lines, end + 1),
  };
}

/**
 * The text of a file from the line `from` on, counted from 0. The text of a `help` page may have
 * steps and search words, and has no questions for a reviewer.
 */
export function readText(
  file: string,
  lines: readonly string[],
  from: number,
  { help = false } = {},
): TextBody {
  const intro: Block[] = [];
  const sections: Section[] = [];
  const notes: ReviewNote[] = [];
  const ids = new Set<string>();
  let clause: string | null = null;

  const blocks = () => sections.at(-1)?.blocks ?? intro;
  let i = from;
  const fail = (message: string): never => {
    throw new LegalDocumentError(file, i + 1, message);
  };
  const inline = (raw: string) => parseInline(raw, fail);
  const isStep = (line: string) => help && /^\d+\. /.test(line);
  const carriesOn = (line: string) =>
    /^\s*[^\s>#|-]/.test(line) && !/^\*\*\d/.test(line) && !isStep(line);
  /** A line and the ones that carry it on, down to a blank line or another kind of line. */
  const paragraph = (first: string): string => {
    let text = first;
    while (carriesOn(lines[i + 1] ?? '')) {
      i += 1;
      text += ` ${(lines[i] ?? '').trim()}`;
    }
    return text;
  };

  for (; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;

    const heading = /^(#+) (.+)$/.exec(line);
    if (heading) {
      const [, marks = '', title = ''] = heading;
      if (marks === '###') {
        if (sections.length === 0) fail('a ### heading stands inside a ## section');
        blocks().push({ kind: 'heading', title: inline(title) });
        continue;
      }
      if (marks !== '##') fail('a heading is ## or ###');
      const numbered = /^(\d+)\. (.+)$/.exec(title);
      const number = numbered?.[1] ?? null;
      const name = numbered?.[2] ?? title;
      const previous = Number(sections.at(-1)?.number ?? 0);
      if (number !== null && Number(number) !== previous + 1) {
        fail(`section ${number} comes after section ${previous}`);
      }
      // A help page's titles are as people speak: "The link doesn't work" is `the-link-doesnt-work`.
      const id = number === null ? slug(help ? name.replaceAll("'", '') : name) : `s${number}`;
      if (ids.has(id)) fail(`two sections are called ${id}`);
      ids.add(id);
      sections.push({ id, number, title: curly(name), blocks: [] });
      clause = number;
      continue;
    }

    if (help && line.startsWith('>')) {
      const section = sections.at(-1);
      const words = /^> \[SEARCH\] (.+)$/.exec(line)?.[1];
      if (!words) return fail('the words to find a section by start with > [SEARCH]');
      if (!section || section.search) return fail('search words stand once, inside a section');
      section.search = words;
      continue;
    }

    if (line.startsWith('>')) {
      const note = /^> \[(LAWYER|OWNERS)\] (.+)$/.exec(line);
      if (!note) fail('a question starts with > [LAWYER] or > [OWNERS]');
      notes.push({
        for: note?.[1] === 'LAWYER' ? 'lawyer' : 'owners',
        text: note?.[2] ?? '',
        about: clause,
        line: i + 1,
      });
      continue;
    }

    if (line.startsWith('- ')) {
      const items: { mark: string | null; text: Inline[] }[] = [];
      for (; (lines[i] ?? '').startsWith('- '); i += 1) {
        const item = /^- (?:\(([a-z]{1,4})\) )?(.+)$/.exec(lines[i] ?? '');
        if (!item) fail('a list item is written `- (a) text` or `- text`');
        const text = paragraph(item?.[2] ?? '');
        items.push({ mark: item?.[1] ? `(${item[1]})` : null, text: inline(text) });
      }
      i -= 1;
      blocks().push({ kind: 'list', items });
      continue;
    }

    if (isStep(line)) {
      const items: Inline[][] = [];
      for (; isStep(lines[i] ?? ''); i += 1) {
        const [, number = '', text = ''] = /^(\d+)\. (.+)$/.exec(lines[i] ?? '') ?? [];
        if (Number(number) !== items.length + 1) fail(`step ${number} is not in its place`);
        items.push(inline(paragraph(text)));
      }
      i -= 1;
      blocks().push({ kind: 'steps', items });
      continue;
    }

    if (line.startsWith('|')) {
      const head = cells(line);
      if (!/^\|(?: *:?-+:? *\|)+$/.test(lines[i + 1] ?? ''))
        fail('a table has a line of --- under its head');
      const rows: Inline[][][] = [];
      const headCells = head.map(inline);
      i += 2;
      for (; (lines[i] ?? '').startsWith('|'); i += 1) {
        const row = cells(lines[i] ?? '');
        if (row.length !== head.length)
          fail(`this row has ${row.length} cells, the head ${head.length}`);
        rows.push(row.map(inline));
      }
      i -= 1;
      blocks().push({ kind: 'table', head: headCells, rows });
      continue;
    }

    const numbered = /^\*\*(\d+(?:\.\d+)+)\*\* (.+)$/.exec(line);
    if (numbered) {
      const [, number = '', text = ''] = numbered;
      const section = sections.at(-1);
      if (section?.number !== number.split('.')[0]) {
        fail(`clause ${number} does not belong in section ${section?.number ?? 'none'}`);
      }
      const id = `c${number.replaceAll('.', '-')}`;
      if (ids.has(id)) fail(`two clauses are numbered ${number}`);
      ids.add(id);
      clause = number;
      blocks().push({ kind: 'clause', number, id, text: inline(paragraph(text)) });
      continue;
    }

    if (/^(?:\d+[.)]|[*+=~_`<!]|---)/.test(line) && !line.startsWith('**')) {
      fail('this kind of line is not used in these texts');
    }
    blocks().push({ kind: 'paragraph', text: inline(paragraph(line)) });
  }

  const slots = new Set<string>();
  const collect = (parts: Inline[]) => {
    for (const part of parts) if (part.kind === 'slot') slots.add(part.name);
  };
  for (const block of [...intro, ...sections.flatMap((s) => s.blocks)]) {
    if (block.kind === 'heading') collect(block.title);
    else if (block.kind === 'list') block.items.forEach((item) => collect(item.text));
    else if (block.kind === 'steps') block.items.forEach(collect);
    else if (block.kind === 'table') [block.head, ...block.rows].flat().forEach(collect);
    else collect(block.text);
  }

  return { intro, sections, notes, slots: [...slots] };
}

/** Where each text is on the site, and the name the others call it by. */
export interface LegalPlace {
  path: string;
  title: string;
}

const NUMBER = '\\d+(?:\\.\\d+)*(?: ?\\([a-z]+\\))*';

/** "clause 7.2 (b)", "sections 4, 5 and 13", and the text they are in, named before or after. */
const referencePattern = (titles: readonly string[]) =>
  new RegExp(
    `(?:\\b(${titles.join('|')})(?: \\(|, ))?\\b(?:[Cc]lauses?|[Ss]ections?) ` +
      `(${NUMBER}(?:(?:,? (?:and|or|to) |, )${NUMBER})*)` +
      `(?: of (?:the|our) (${titles.join('|')}|[A-Z][A-Za-z ]* (?:Terms|Policy|Notice|Licence|Wording)))?`,
    'g',
  );

/**
 * Turns every "clause 7.2", "sections 4, 5 and 13" and "the Privacy Policy (section 9)" in the
 * texts into links to that place. Throws on one that points at nothing: a clause that was
 * renumbered or removed, or a text by a name none has.
 */
export function linkReferences<Name extends string>(
  documents: Readonly<Record<Name, LegalDocument>>,
  places: Readonly<Record<Name, LegalPlace>>,
): Record<Name, LegalDocument> {
  const names = Object.keys(documents) as Name[];
  const targets = Object.fromEntries(
    names.map((name) => [
      name,
      new Set(
        documents[name].sections.flatMap((section) => [
          section.id,
          ...section.blocks.flatMap((block) => (block.kind === 'clause' ? [block.id] : [])),
        ]),
      ),
    ]),
  ) as Record<Name, Set<string>>;

  const pattern = referencePattern(names.map((name) => places[name].title));
  const link = (from: Name, parts: Inline[]): Inline[] =>
    parts.flatMap((part): Inline[] => {
      if (part.kind !== 'text') return [part];
      const out: Inline[] = [];
      let at = 0;
      for (const match of part.text.matchAll(pattern)) {
        const [whole, before = '', numbers = '', after = ''] = match;
        const title = before || after;
        const other = names.find((name) => places[name].title === title);
        if (title && !other) throw new Error(`${from}: "${whole}" names a text there is none of`);
        const target = other ?? from;
        const start = match.index + whole.indexOf(numbers, before.length);
        for (const number of numbers.matchAll(/\d+(?:\.\d+)*/g)) {
          const [value] = number;
          const id = value.includes('.') ? `c${value.replaceAll('.', '-')}` : `s${value}`;
          if (!targets[target].has(id)) {
            throw new Error(`${from}: "${whole}" points at ${value}, which is not in ${target}`);
          }
          const place = start + number.index;
          out.push({ ...part, text: part.text.slice(at, place) });
          const path = target === from ? '' : places[target].path;
          out.push({ kind: 'link', text: value, href: `${path}#${id}` });
          at = place + value.length;
        }
      }
      out.push({ ...part, text: part.text.slice(at) });
      return out.filter((piece) => piece.kind !== 'text' || piece.text !== '');
    });

  return Object.fromEntries(
    names.map((name) => {
      const inline = (parts: Inline[]) => link(name, parts);
      const block = (b: Block): Block => {
        switch (b.kind) {
          case 'heading':
            return b;
          case 'list':
            return { ...b, items: b.items.map((item) => ({ ...item, text: inline(item.text) })) };
          case 'steps':
            return { ...b, items: b.items.map(inline) };
          case 'table':
            return { ...b, rows: b.rows.map((row) => row.map(inline)) };
          default:
            return { ...b, text: inline(b.text) };
        }
      };
      const d = documents[name];
      return [
        name,
        {
          ...d,
          intro: d.intro.map(block),
          sections: d.sections.map((section) => ({
            ...section,
            blocks: section.blocks.map(block),
          })),
        },
      ];
    }),
  ) as Record<Name, LegalDocument>;
}

/**
 * One clause of a text in plain words, for a page that has to say exactly that. It throws when the
 * clause is not there or has a slot in it, so a text that was renumbered fails a test.
 */
export function clauseWords(document: LegalDocument, number: string): string {
  const clause = document.sections
    .flatMap(({ blocks }) => blocks)
    .find((block) => block.kind === 'clause' && block.number === number);
  if (clause?.kind !== 'clause') {
    throw new Error(`${document.document}.md has no clause ${number}`);
  }
  return clause.text
    .map((part) => {
      if (part.kind === 'slot') throw new Error(`${document.document}.md ${number} has a slot`);
      return part.text;
    })
    .join('');
}
