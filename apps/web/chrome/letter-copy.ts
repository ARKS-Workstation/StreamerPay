import { PROBLEM_WORDS } from './variant-copy';

/**
 * What the check found in a letter (`checkLetter`), as a line a founder can act on: "A link that
 * isn’t ours, “evil.example”". A kind that an earlier version stored is shown by its name.
 */
export function describeFinding({ kind, found }: { kind: string; found: string }): string {
  switch (kind) {
    case 'empty':
      return 'Write something here first';
    case 'name':
      return 'Sign with a first name, in Latin letters';
    case 'no_slots':
      return 'The subject takes no slots. Write it out';
    case 'no_value':
      return `There is no value for ${found} for this person`;
    default: {
      const words: Readonly<Record<string, string>> = PROBLEM_WORDS;
      const what = Object.hasOwn(words, kind) ? (words[kind] ?? kind) : kind.replaceAll('_', ' ');
      return `${what.charAt(0).toUpperCase()}${what.slice(1)}, “${found}”`;
    }
  }
}
