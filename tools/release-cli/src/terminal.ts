import { CommandError } from './keys';

/** Where a command writes and asks, so tests can stand in for the person. */
export interface Terminal {
  /** Results: what a script or the clipboard may take. */
  out(text: string): void;
  /** Everything said to the person. */
  say(text: string): void;
  /** Asks for a secret without showing it. */
  askHidden(question: string): Promise<string>;
  /** Asks for something that everybody may see. */
  ask(question: string): Promise<string>;
  /** The folder the command was typed in. */
  cwd: string;
}

/** What `askHidden` and `askShown` need of a terminal's input. */
export interface HiddenInput {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  setEncoding(encoding: 'utf8'): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  off(event: 'data', listener: (chunk: string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

const ENTER = /[\r\n]/;
const CTRL_C = '\u0003';
const BACKSPACE = /[\u007f\b]/;

/**
 * Reads one line with nothing shown. Only from a terminal: a passphrase in a pipe or an argument
 * would end up in a shell's history or a process list.
 */
export const askHidden = (
  question: string,
  input: HiddenInput,
  show: (text: string) => void,
): Promise<string> => askLine(question, input, show, false);

/** Reads one line, and shows it as it is typed. A pipe cannot answer for the person here either. */
export const askShown = (
  question: string,
  input: HiddenInput,
  show: (text: string) => void,
): Promise<string> => askLine(question, input, show, true);

async function askLine(
  question: string,
  input: HiddenInput,
  show: (text: string) => void,
  echo: boolean,
): Promise<string> {
  if (!input.isTTY || !input.setRawMode) {
    throw new CommandError('Run this in a terminal: what it asks for is typed, never passed in.');
  }
  // Echo goes off before the question shows, or a quick answer would appear on the screen.
  input.setRawMode(true);
  input.setEncoding('utf8');
  input.resume();
  show(question);
  return new Promise((resolve, reject) => {
    let typed = '';
    const end = (settle: () => void) => {
      input.off('data', listen);
      input.setRawMode?.(false);
      input.pause();
      show('\n');
      settle();
    };
    const listen = (chunk: string) => {
      // Arrow and function keys arrive as one escape sequence.
      if (chunk.startsWith('\u001b')) return;
      for (const character of chunk) {
        if (character === CTRL_C) return end(() => reject(new CommandError('Stopped.')));
        if (ENTER.test(character)) return end(() => resolve(typed));
        if (BACKSPACE.test(character)) {
          if (echo && typed) show('\b \b');
          typed = typed.slice(0, -1);
        } else {
          typed += character;
          if (echo) show(character);
        }
      }
    };
    input.on('data', listen);
  });
}
