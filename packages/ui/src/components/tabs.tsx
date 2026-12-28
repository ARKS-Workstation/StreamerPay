'use client';

import * as RadixTabs from '@radix-ui/react-tabs';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import styles from './tabs.module.css';

/**
 * Tabs (design 7.2) on Radix: `label` type, the current one in text colour with a 2px accent line
 * under it that slides to a new tab (6.2; at once under reduced motion or in the console). Arrow
 * keys move between tabs.
 */
export interface TabItem {
  value: string;
  label: string;
  content: ReactNode;
  disabled?: boolean;
}

export function Tabs({
  items,
  defaultValue,
  label,
}: {
  items: readonly TabItem[];
  defaultValue?: string;
  /** What the tabs choose between, for assistive tech. */
  label: string;
}) {
  const [value, setValue] = useState(defaultValue ?? items[0]?.value ?? '');
  const list = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const tabs = list.current;
    if (!tabs) return;
    const place = () => {
      const current = tabs.querySelector<HTMLElement>('[data-state="active"]');
      if (!current) return;
      // The bottom of its own row, where the tabs took more than one.
      const up = current.offsetTop + current.offsetHeight - tabs.clientHeight;
      // Set through the CSSOM: the CSP allows no inline style attributes.
      line.current?.style.setProperty(
        'transform',
        `translate(${current.offsetLeft}px, ${up}px) scaleX(${current.offsetWidth})`,
      );
    };
    place();
    const resized = new ResizeObserver(place);
    resized.observe(tabs);
    return () => resized.disconnect();
  }, [value]);

  return (
    <RadixTabs.Root value={value} onValueChange={setValue}>
      <RadixTabs.List ref={list} aria-label={label} className={styles.list}>
        {items.map((item) => (
          <RadixTabs.Trigger
            key={item.value}
            value={item.value}
            disabled={item.disabled}
            className={`t-label ${styles.trigger}`}
          >
            {item.label}
          </RadixTabs.Trigger>
        ))}
        <span
          ref={line}
          className={`${styles.line} sp-tab-indicator`}
          aria-hidden="true"
          data-tab-line=""
        />
      </RadixTabs.List>
      {items.map((item) => (
        <RadixTabs.Content key={item.value} value={item.value} className={styles.panel}>
          {item.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}

/**
 * A segmented control: one choice among a few, as a radio group (arrow keys move the choice).
 */
export function SegmentedControl<T extends string>({
  label,
  showLabel = false,
  labelSize = 'body',
  fill = false,
  name,
  options,
  value,
  defaultValue,
  onChange,
}: {
  label: string;
  /** Writes the label above the options, where nothing else on the page names them. */
  showLabel?: boolean;
  /** `label` beside other fields, whose names are that small. */
  labelSize?: 'body' | 'label';
  /** As wide as the fields around it, with its options equally wide: they never take a second row. */
  fill?: boolean;
  name: string;
  options: readonly { value: T; label: string }[];
  value?: T;
  defaultValue?: T;
  onChange?: (value: T) => void;
}) {
  const labelId = useId();
  const control = (
    <fieldset
      className={fill ? `${styles.segmented} ${styles.fill}` : styles.segmented}
      {...(showLabel ? { 'aria-labelledby': labelId } : { 'aria-label': label })}
    >
      {options.map((option) => (
        <label key={option.value} className={styles.segment}>
          <input
            type="radio"
            name={name}
            value={option.value}
            {...(value !== undefined
              ? { checked: value === option.value, onChange: () => onChange?.(option.value) }
              : {
                  defaultChecked: defaultValue === option.value,
                  onChange: () => onChange?.(option.value),
                })}
          />
          <span className="t-label">{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
  if (!showLabel) return control;
  return (
    <div className={fill ? `${styles.labelled} ${styles.fill}` : styles.labelled}>
      <span id={labelId} className={labelSize === 'label' ? 't-label' : 't-body'}>
        {label}
      </span>
      {control}
    </div>
  );
}
