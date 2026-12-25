import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { CompanyIdentity } from '@sp/config';
import { WITHDRAWAL_PATH } from '@sp/domain';
import type { PrintedLine, PrintedSection, ReceiptWithdrawal } from '@sp/emails';

/**
 * The words that a receipt repeats for a buyer in the EU or the UK (plan 6.1 step 4): sections 4, 5
 * and 7 of `content/legal/withdrawal.md`, as its own clause 1.3 says. The same file is what the
 * checkout and /terms/withdrawal show, so that the three never differ.
 */
export interface WithdrawalText {
  version: string;
  /** Section 4: that the buyer asked for the download at once, and what it does. */
  confirmation: readonly PrintedLine[];
  /** Section 5, the information about the right, and section 7, the form. */
  sections: readonly PrintedSection[];
}

/** The company's details that these sections name. */
export type WithdrawalCompany = CompanyIdentity & { contactEmail: string };

/**
 * Reads the text, or throws: it is read as the worker starts, so a text that this cannot print stops
 * the release and not a receipt. It takes numbered clauses and lettered points, and nothing else.
 */
export function withdrawalText(
  company: WithdrawalCompany,
  text: string = readWithdrawalFile(),
): WithdrawalText {
  const [, head = '', body = ''] = /^---\r?\n(.*?)\r?\n---\r?\n(.*)$/s.exec(text) ?? [];
  const version = /^version: (['"]?)([A-Za-z0-9_.-]{1,60})\1\r?$/m.exec(head)?.[2];
  if (!version) throw new Error('content/legal/withdrawal.md does not say its version');
  const values: Record<string, string> = {
    'company.legal_name': company.legalName,
    'company.postal_address': company.postalAddress,
    'company.contact_email': company.contactEmail,
  };
  const section = (number: string): PrintedSection => {
    const [, title, lines] =
      new RegExp(`^## ${number}\\. (.+?)\\r?\\n(.*?)(?=^## |$(?![\\s\\S]))`, 'ms').exec(body) ?? [];
    if (!title || !lines) throw new Error(`content/legal/withdrawal.md has no section ${number}`);
    return {
      number,
      title: title.trim(),
      lines: lines
        .split(/\r?\n/)
        // The file's own notes to the lawyer and to the owners are never shown.
        .filter((line) => line.trim() !== '' && !/^> \[(LAWYER|OWNERS)\]/.test(line))
        .map((line) => printed(line, values)),
    };
  };
  return { version, confirmation: section('4').lines, sections: [section('5'), section('7')] };
}

/** "**5.1** You have the right …" is a clause, and "- (a) open your library …" a point of it. */
function printed(line: string, values: Record<string, string>): PrintedLine {
  const [, clause, point, text = ''] =
    /^(?:\*\*(\d+\.\d+)\*\*|- (\([a-z]\))) (.+)$/.exec(line) ?? [];
  const mark = clause ?? point;
  const filled = text.replace(/\{\{([a-z_.]+)\}\}/g, (slot, name: string) => values[name] ?? slot);
  // Anything that is left over would be printed as it is written, signs and all.
  if (!mark || /[*_`#[\]{}|<>]/.test(filled)) {
    throw new Error(`content/legal/withdrawal.md has a line that a receipt cannot print: ${line}`);
  }
  return { mark, text: filled.trim(), point: point !== undefined };
}

/** What a receipt prints of it, and null when the buyer has no such right. */
export function receiptWithdrawal(
  text: WithdrawalText,
  origin: string,
  buyer: { mayWithdraw: boolean; agreed: boolean },
): ReceiptWithdrawal | null {
  if (!buyer.mayWithdraw && !buyer.agreed) return null;
  return {
    version: text.version,
    url: `${origin}${WITHDRAWAL_PATH}`,
    confirmation: buyer.agreed ? text.confirmation : [],
    sections: text.sections,
  };
}

/** From the repository the worker runs in: as source, or as its bundle, which is less deep. */
function readWithdrawalFile(): string {
  for (let folder = import.meta.dirname; ; folder = dirname(folder)) {
    const file = join(folder, 'content', 'legal', 'withdrawal.md');
    if (existsSync(file)) return readFileSync(file, 'utf8');
    if (dirname(folder) === folder) {
      throw new Error('content/legal/withdrawal.md is not with the worker');
    }
  }
}
