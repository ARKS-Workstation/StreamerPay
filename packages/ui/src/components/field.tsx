'use client';

import { ChevronDown, CircleAlert, type LucideIcon } from 'lucide-react';
import {
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';

import styles from './field.module.css';
import { Icon } from './icon';
import { ShortcutHint, useShortcutKey } from './shortcuts';

/**
 * Text fields, select and textarea (design 7.1, 7.2): the label above, help below in `body-sm`;
 * an error replaces the help, with a 16px icon, and is linked by `aria-describedby`; the input is
 * kept. A field that cannot be used now says why (`disabledReason`): it stays focusable and
 * readable, marked `aria-disabled` and read-only, with the reason as its help line.
 */

interface FieldText {
  label: string;
  help?: ReactNode;
  error?: string;
  disabledReason?: string;
  /** Gallery only: show a state without the pointer or keyboard. */
  forceState?: 'hover' | 'focus';
}

interface FieldControl {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}

/** The label, the control and its help, reason or error, wired together. */
export function FieldShell({
  label,
  help,
  error,
  disabledReason,
  id: ownId,
  className,
  children,
}: Omit<FieldText, 'forceState'> & {
  /** The control's own id, for an address that leads to it (`#creator-code`). */
  id?: string;
  className?: string;
  children: (control: FieldControl) => ReactNode;
}) {
  const madeId = useId();
  const id = ownId ?? madeId;
  const noteId = `${id}-note`;
  const note = error ?? disabledReason ?? help;
  return (
    <div className={[styles.field, className ?? ''].filter(Boolean).join(' ')}>
      <label htmlFor={id} className={`t-label ${styles.label}`}>
        {label}
      </label>
      {children({ id, describedBy: note ? noteId : undefined, invalid: Boolean(error) })}
      {error ? (
        <p id={noteId} className={`t-body-sm ${styles.error}`}>
          <Icon icon={CircleAlert} size={16} />
          <span>{error}</span>
        </p>
      ) : note ? (
        <p id={noteId} className={`t-body-sm ${styles.help}`}>
          {note}
        </p>
      ) : null}
    </div>
  );
}

const controlProps = (
  control: FieldControl,
  disabledReason: string | undefined,
  forceState: FieldText['forceState'],
) => ({
  id: control.id,
  'aria-describedby': control.describedBy,
  'aria-invalid': control.invalid || undefined,
  'aria-disabled': disabledReason ? true : undefined,
  'data-force': forceState,
});

/** A text or email field, with an optional icon before it and an action after it. */
export function TextField({
  label,
  help,
  error,
  disabledReason,
  id,
  forceState,
  prefixIcon,
  suffix,
  action,
  shortcut,
  className,
  readOnly,
  type = 'text',
  ...rest
}: FieldText & {
  /** The input's own id, for an address that leads to it (`#creator-code`). */
  id?: string;
  prefixIcon?: LucideIcon;
  /** An action inside the field's end, such as a small Copy button. */
  suffix?: ReactNode;
  ref?: Ref<HTMLInputElement>;
  /** A button beside the field, such as Apply: an error shows under both. */
  action?: ReactNode;
  /** The key that puts the keyboard in it (design 8.2), shown at its end. */
  shortcut?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'id'>) {
  const key = useShortcutKey(shortcut);
  return (
    <FieldShell
      label={label}
      help={help}
      error={error}
      disabledReason={disabledReason}
      id={id}
      className={className}
    >
      {(control) => {
        const field = (
          <span
            className={[
              styles.control,
              prefixIcon ? styles.hasPrefix : '',
              suffix ? styles.hasSuffix : key ? styles.hasKey : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {prefixIcon ? <Icon icon={prefixIcon} size={16} className={styles.prefix} /> : null}
            <input
              {...rest}
              {...controlProps(control, disabledReason, forceState)}
              type={type}
              readOnly={readOnly || Boolean(disabledReason)}
              className={`t-body ${styles.input}`}
              {...(key ? { 'aria-keyshortcuts': key } : {})}
            />
            {suffix ? (
              <span className={styles.suffix}>{suffix}</span>
            ) : key ? (
              <span className={styles.key}>
                <ShortcutHint keys={[key]} />
              </span>
            ) : null}
          </span>
        );
        return action ? (
          <span className={styles.withAction}>
            {field}
            {action}
          </span>
        ) : (
          field
        );
      }}
    </FieldShell>
  );
}

/** A multi-line field. */
export function TextArea({
  label,
  help,
  error,
  disabledReason,
  forceState,
  className,
  readOnly,
  ...rest
}: FieldText & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'id'>) {
  return (
    <FieldShell
      label={label}
      help={help}
      error={error}
      disabledReason={disabledReason}
      className={className}
    >
      {(control) => (
        <textarea
          {...rest}
          {...controlProps(control, disabledReason, forceState)}
          readOnly={readOnly || Boolean(disabledReason)}
          className={`t-body ${styles.input}`}
        />
      )}
    </FieldShell>
  );
}

/** A native select, styled; its options are the browser's own, so it works everywhere. */
export function SelectField({
  label,
  help,
  error,
  disabledReason,
  forceState,
  options,
  className,
  onChange,
  ...rest
}: FieldText & {
  options: readonly { value: string; label: string }[];
} & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id' | 'children'>) {
  return (
    <FieldShell
      label={label}
      help={help}
      error={error}
      disabledReason={disabledReason}
      className={className}
    >
      {(control) => (
        <span className={styles.control}>
          <select
            {...rest}
            {...controlProps(control, disabledReason, forceState)}
            onChange={onChange}
            // A select has no read-only state: one that can't be used neither opens nor changes
            // from the keyboard, and stays focusable so its reason can be read.
            {...(disabledReason
              ? {
                  onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(),
                  onKeyDown: (event: { key: string; preventDefault(): void }) => {
                    if (event.key !== 'Tab') event.preventDefault();
                  },
                }
              : {})}
            className={`t-body ${styles.input}`}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <Icon icon={ChevronDown} size={16} className={styles.chevron} />
        </span>
      )}
    </FieldShell>
  );
}

/**
 * On submit, focus moves to the first invalid field (design 7.1), or to the first choice of a group
 * that is. True if there was one.
 */
export function focusFirstInvalid(form: HTMLFormElement): boolean {
  const first = form.querySelector<HTMLElement>('[aria-invalid="true"]');
  const field = first?.matches('fieldset') ? first.querySelector<HTMLElement>('input') : first;
  field?.focus();
  return first !== null;
}
