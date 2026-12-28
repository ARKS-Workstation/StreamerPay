'use client';

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type InputHTMLAttributes,
} from 'react';

import { shake } from '../motion/animate';
import { FieldShell } from './field';
import styles from './field.module.css';

/** What each kind of code is made of, and how the field shows it. */
const KINDS = {
  /** The 6-digit sign-in code. */
  digits: {
    length: 6,
    clean: (typed: string) => typed.replace(/\D/g, ''),
    show: (code: string) => code,
    pattern: (length: number) => `\\d{${length}}`,
    attributes: { inputMode: 'numeric', autoComplete: 'one-time-code' },
  },
  /**
   * The code on a game's screen (`/activate`): `WDJB-MJHT`, in capitals and with its hyphen however
   * it is typed. A digit is never part of one, but stays to be seen: the person misread a letter.
   */
  activation: {
    length: 8,
    clean: (typed: string) => typed.toUpperCase().replace(/[^A-Z0-9]/g, ''),
    show: (code: string) => (code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code),
    pattern: () => '[A-Z0-9]{4}-[A-Z0-9]{4}',
    attributes: {
      inputMode: 'text',
      autoComplete: 'off',
      autoCapitalize: 'characters',
      autoCorrect: 'off',
      spellCheck: false,
    },
  },
} as const;

/**
 * A short code (design 7.2): one field, not a box for each character, in `mono-xl` with wide
 * tracking. The sign-in code has a numeric keyboard and one-time-code autofill; the code of a
 * game's screen (`kind="activation"`) gets its capitals and its hyphen by itself. Pasting works
 * (what cannot be part of the code is dropped, and a whole code replaces what was there), and with
 * the last character the field submits itself. A wrong code shakes the field (6.2) and says how
 * many tries are left; bump `errorKey` for each wrong attempt.
 */
export function CodeInput({
  kind = 'digits',
  label = 'Code',
  length = KINDS[kind].length,
  help,
  error,
  triesLeft,
  errorKey = 0,
  onComplete,
  autoSubmit = true,
  name = 'code',
  className,
  ...rest
}: {
  kind?: keyof typeof KINDS;
  label?: string;
  length?: number;
  help?: string;
  /** What went wrong ("That code didn't match."). */
  error?: string;
  /** Shown after the error. */
  triesLeft?: number;
  /** Changes with each wrong attempt, to shake again. */
  errorKey?: number;
  onComplete?: (code: string) => void;
  /** Submit the form the field sits in once the code is complete. */
  autoSubmit?: boolean;
} & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'id' | 'value' | 'defaultValue' | 'onChange' | 'onPaste' | 'type' | 'inputMode' | 'autoComplete'
>) {
  const { clean, show, pattern, attributes } = KINDS[kind];
  // A new object for every change, also for one that leaves the code as it was (the hyphen was
  // deleted): the caret has to be put back either way. Until the first one it stays where it is.
  const [field, setField] = useState<{ code: string; caret: number | null }>({
    code: '',
    caret: null,
  });
  const input = useRef<HTMLInputElement>(null);
  // Submit once the cleaned code is in the field: during the change event it still holds what was
  // typed or pasted, which would fail the field's own pattern.
  const submitWhenComplete = useRef(false);

  useLayoutEffect(() => {
    // The caret jumps to the end whenever the field shows something else than what was typed.
    if (field.caret !== null && input.current && document.activeElement === input.current) {
      input.current.setSelectionRange(field.caret, field.caret);
    }
  }, [field]);

  useEffect(() => {
    if (submitWhenComplete.current && field.code.length === length) {
      submitWhenComplete.current = false;
      input.current?.form?.requestSubmit();
    }
  }, [field, length]);

  useEffect(() => {
    if (errorKey > 0 && input.current) {
      shake(input.current);
      input.current.focus();
      input.current.select();
    }
  }, [errorKey]);

  const take = (code: string, caret: number) => {
    setField({ code, caret });
    if (code.length === length && code !== field.code) {
      onComplete?.(code);
      submitWhenComplete.current = autoSubmit;
    }
  };

  // Typed before the page's scripts ran, as on a slow phone: in the field, and not ours yet. It is
  // taken before the next letter can come.
  const takeEarly = useEffectEvent(() => {
    const early = clean(input.current?.value ?? '').slice(0, length);
    if (early) take(early, show(early).length);
  });
  useLayoutEffect(() => takeEarly(), []);

  const message =
    error && triesLeft !== undefined
      ? `${error} ${triesLeft} ${triesLeft === 1 ? 'try' : 'tries'} left.`
      : error;

  return (
    <FieldShell label={label} help={help} error={message} className={className}>
      {(control) => (
        // A field without a type of its own takes the one around it (base.css): the size of a code.
        <span className={`t-mono-xl ${styles.control}`}>
          <input
            {...rest}
            {...attributes}
            ref={input}
            id={control.id}
            name={name}
            aria-describedby={control.describedBy}
            aria-invalid={control.invalid || undefined}
            type="text"
            pattern={pattern(length)}
            value={show(field.code)}
            className={`${styles.input} ${styles.code}`}
            data-code={kind}
            onChange={(event) => {
              const { value, selectionStart } = event.target;
              const code = clean(value).slice(0, length);
              const before = clean(value.slice(0, selectionStart ?? value.length)).length;
              const { inputType } = event.nativeEvent as InputEvent;
              // Deleting forwards only took the hyphen, which comes back: step over it.
              const over = inputType === 'deleteContentForward' && code === field.code;
              const caret = over
                ? show(code.slice(0, before + 1)).length - 1
                : show(code.slice(0, before)).length;
              take(code, caret);
            }}
            onPaste={(event) => {
              const pasted = clean(event.clipboardData.getData('text'));
              if (pasted.length !== length) return;
              event.preventDefault();
              take(pasted, show(pasted).length);
            }}
          />
        </span>
      )}
    </FieldShell>
  );
}
