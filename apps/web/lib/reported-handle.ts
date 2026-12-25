import { readCreatorHandle } from '@sp/domain/links';

/**
 * The handle in what a founder pastes from a report: the page's address, with whatever hangs from
 * it, or the name at its end alone. Null when it could be nobody's.
 */
export function reportedHandle(raw: string): string | null {
  const inAddress = /(?:^|\/)c\/([^/?#\s]+)/i.exec(raw)?.[1];
  return readCreatorHandle(inAddress ?? raw.trim().replace(/^@/, ''));
}
