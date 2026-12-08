'use client';

import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react';

import { shake } from '../motion/animate';
import { FieldShell } from './field';
import styles from './field.module.css';

/**
 * The sign-in code (design 7.2): one field, not six boxes, in `mono-xl` with wide tracking,
 * numeric keyboard and one-time-code autofill. Pasting works (only the digits are kept), and at
 * the sixth digit it submits itself. A wrong code shakes the field (6.2) and says how many tries
 * are left; bump `errorKey` for each wrong attempt.
 */
export function CodeInput({
  label = 'Code',
  length = 6,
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
  'id' | 'value' | 'defaultValue' | 'onChange' | 'type' | 'inputMode' | 'autoComplete'
>) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);
  // Submit once the cleaned digits are in the field: during the change event it still holds what
  // was typed or pasted, which would fail the field's own pattern.
  const submitWhenComplete = useRef(false);

  useEffect(() => {
    if (submitWhenComplete.current && value.length === length) {
      submitWhenComplete.current = false;
      input.current?.form?.requestSubmit();
    }
  }, [value, length]);

  useEffect(() => {
    if (errorKey > 0 && input.current) {
      shake(input.current);
      input.current.select();
    }
  }, [errorKey]);

  const message =
    error && triesLeft !== undefined
      ? `${error} ${triesLeft} ${triesLeft === 1 ? 'try' : 'tries'} left.`
      : error;

  return (
    <FieldShell label={label} help={help} error={message} className={className}>
      {(control) => (
        <input
          {...rest}
          ref={input}
          id={control.id}
          name={name}
          aria-describedby={control.describedBy}
          aria-invalid={control.invalid || undefined}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern={`\\d{${length}}`}
          value={value}
          className={`t-mono-xl ${styles.input} ${styles.code}`}
          onChange={(event) => {
            const digits = event.target.value.replace(/\D/g, '').slice(0, length);
            setValue(digits);
            if (digits.length === length && digits !== value) {
              onComplete?.(digits);
              submitWhenComplete.current = autoSubmit;
            }
          }}
        />
      )}
    </FieldShell>
  );
}
