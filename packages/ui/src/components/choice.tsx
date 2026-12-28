'use client';

import * as RadixSwitch from '@radix-ui/react-switch';
import { useId, type InputHTMLAttributes, type ReactNode } from 'react';

import styles from './choice.module.css';
import { ProblemText } from './problem-text';

/**
 * Checkbox, radio and switch (design 7.2): native checkbox and radio inputs, so forms and
 * keyboards behave as everywhere (Space toggles, arrow keys move within a radio group); the
 * switch is Radix's. The label is clickable. One that cannot be used says why (`disabledReason`)
 * and stays focusable but does not change.
 */

interface ChoiceText {
  label: ReactNode;
  /** One line under the label. */
  note?: ReactNode;
  disabledReason?: string;
}

function Choice({
  type,
  label,
  note,
  error,
  small = false,
  disabledReason,
  className,
  onClick,
  ...rest
}: ChoiceText & { type: 'checkbox' | 'radio'; error?: ReactNode; small?: boolean } & Omit<
    InputHTMLAttributes<HTMLInputElement>,
    'type'
  >) {
  const id = useId();
  const text = disabledReason ?? note;
  const noteId = text ? `${id}-note` : null;
  const errorId = error ? `${id}-error` : null;
  return (
    <span
      className={[styles.choiceWrap, disabledReason ? styles.disabled : '', className ?? '']
        .filter(Boolean)
        .join(' ')}
    >
      <label className={small ? `${styles.choice} ${styles.small}` : styles.choice}>
        <input
          {...rest}
          type={type}
          className={[styles.box, type === 'radio' ? styles.radio : ''].filter(Boolean).join(' ')}
          aria-disabled={disabledReason ? true : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={[noteId, errorId].filter(Boolean).join(' ') || undefined}
          onClick={(event) => {
            if (disabledReason) event.preventDefault();
            else onClick?.(event);
          }}
        />
        <span className={`${small ? 't-body-sm' : 't-body'} ${styles.label}`}>{label}</span>
      </label>
      {/* Outside the label: the note describes the choice, it is not part of its name. */}
      {noteId ? (
        <span id={noteId} className={`t-body-sm ${styles.note}`}>
          {text}
        </span>
      ) : null}
      {errorId ? (
        <ProblemText as="span" id={errorId} className={styles.error}>
          {error}
        </ProblemText>
      ) : null}
    </span>
  );
}

export function Checkbox(
  props: ChoiceText & {
    /** Why it has to be ticked, once a form was sent without. */
    error?: ReactNode;
    /** In a table: of the type that its cells have. */
    small?: boolean;
  } & Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>,
) {
  return <Choice {...props} type="checkbox" />;
}

export function Radio(props: ChoiceText & Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  return <Choice {...props} type="radio" />;
}

/** Radios under one legend; a note and an error are announced for the whole group. */
export function RadioGroup({
  legend,
  note,
  error,
  children,
}: {
  legend: string;
  /** Why it is asked, under the legend. */
  note?: string;
  error?: string;
  children: ReactNode;
}) {
  const id = useId();
  const noteId = note ? `${id}-note` : undefined;
  const errorId = `${id}-error`;
  return (
    <fieldset
      className={styles.group}
      aria-describedby={[noteId, error && errorId].filter(Boolean).join(' ') || undefined}
      aria-invalid={error ? true : undefined}
    >
      <legend className={`t-label ${styles.legend}`}>{legend}</legend>
      {noteId ? (
        <p id={noteId} className={`t-body-sm ${styles.note}`}>
          {note}
        </p>
      ) : null}
      {children}
      {error ? <ProblemText id={errorId}>{error}</ProblemText> : null}
    </fieldset>
  );
}

/** An on/off switch: accent with an on-accent knob when on. */
export function Switch({
  label,
  note,
  disabledReason,
  checked,
  defaultChecked,
  onCheckedChange,
  name,
}: ChoiceText & {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  name?: string;
}) {
  const id = useId();
  const noteId = `${id}-note`;
  const text = disabledReason ?? note;
  return (
    <span
      className={[styles.choiceWrap, disabledReason ? styles.disabled : '']
        .filter(Boolean)
        .join(' ')}
    >
      <span className={styles.choice}>
        <RadixSwitch.Root
          id={id}
          name={name}
          className={styles.switch}
          {...(checked !== undefined ? { checked } : {})}
          {...(defaultChecked !== undefined ? { defaultChecked } : {})}
          onCheckedChange={disabledReason ? undefined : onCheckedChange}
          // Radix's own `disabled` would take it out of the tab order; this keeps it readable.
          onClick={disabledReason ? (event) => event.preventDefault() : undefined}
          aria-disabled={disabledReason ? true : undefined}
          aria-describedby={text ? noteId : undefined}
        >
          <RadixSwitch.Thumb className={styles.knob} />
        </RadixSwitch.Root>
        <label htmlFor={id} className={`t-body ${styles.label}`}>
          {label}
        </label>
      </span>
      {text ? (
        <span id={noteId} className={`t-body-sm ${styles.note} ${styles.switchNote}`}>
          {text}
        </span>
      ) : null}
    </span>
  );
}
