'use client';

import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

import styles from './position-picker.module.css';

/** A place in the picture that something can stand at. */
export interface PositionTarget<P extends string> {
  value: P;
  /** What the picker calls it: "Top left". */
  label: string;
  row: 'top' | 'bottom';
  column: 'left' | 'center' | 'right';
}

const COLUMN = { left: 0, center: 1, right: 2 } as const;

/** The target that an arrow key leads to: along its row, or to the nearest one in the other. */
function towards<P extends string>(
  from: PositionTarget<P>,
  free: readonly PositionTarget<P>[],
  key: string,
): PositionTarget<P> | undefined {
  const at = COLUMN[from.column];
  const nearest = (candidates: PositionTarget<P>[]) =>
    candidates.sort((a, b) => Math.abs(COLUMN[a.column] - at) - Math.abs(COLUMN[b.column] - at))[0];
  const along = (side: number) =>
    nearest(free.filter(({ row, column }) => row === from.row && (COLUMN[column] - at) * side > 0));
  switch (key) {
    case 'ArrowLeft':
      return along(-1);
    case 'ArrowRight':
      return along(1);
    case 'ArrowUp':
      return nearest(free.filter(({ row }) => from.row === 'bottom' && row === 'top'));
    case 'ArrowDown':
      return nearest(free.filter(({ row }) => from.row === 'top' && row === 'bottom'));
    default:
      return undefined;
  }
}

/**
 * Picks where something stands in a 16:9 picture (design 7.2): a neutral frame with a target at each
 * place it may have. A click takes one, and the arrow keys move from one to the next the way they
 * point. The one that is taken has the accent outline, with what stands there drawn in it. A place
 * that something else has cannot be taken; what that is stands there too.
 *
 * The frame is a container for sizes: 1cqw in what is drawn is a hundredth of the picture's width.
 * It has the dark tokens in both themes, as everything has that we show over a game (design 8.3).
 */
export function PositionPicker<P extends string>({
  label,
  targets,
  value,
  onChange,
  part,
  rest,
  other,
}: {
  /** What is placed: "Where alerts show". */
  label: string;
  targets: readonly PositionTarget<P>[];
  /** Null while nobody has picked one. */
  value: P | null;
  onChange: (value: P) => void;
  /** What stands there, drawn. */
  part: ReactNode;
  /** What the middle of the picture shows while nobody has picked a place. */
  rest?: ReactNode;
  /** What has a place already, and why that one is not free: "The counter is here". */
  other?: { at: P; says: string; part: ReactNode };
}) {
  const name = useId();
  const frame = useRef<HTMLDivElement>(null);
  const free = targets.filter((target) => target.value !== other?.at);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const { value: focused } = event.target as HTMLInputElement;
    const from = targets.find((target) => target.value === (value ?? focused));
    if (!event.key.startsWith('Arrow') || !from) return;
    // The browser's own arrows go through radios in the order of the page, not of the picture.
    event.preventDefault();
    const next = towards(from, [...free], event.key);
    if (!next) return;
    onChange(next.value);
    frame.current?.querySelector<HTMLInputElement>(`input[value="${next.value}"]`)?.focus();
  };
  return (
    <fieldset className={styles.picker}>
      <legend className={`t-label ${styles.legend}`}>{label}</legend>
      <div
        ref={frame}
        className={styles.frame}
        data-theme="dark"
        data-columns={targets.some(({ column }) => column === 'center') ? 3 : 2}
        onKeyDown={onKeyDown}
      >
        {value === null && rest ? (
          <span className={styles.rest} aria-hidden="true">
            {rest}
          </span>
        ) : null}
        {targets.map((target) => {
          const taken = target.value === other?.at;
          return (
            <label
              key={target.value}
              className={styles.target}
              data-row={target.row}
              data-column={target.column}
              data-taken={taken ? '' : undefined}
            >
              <input
                type="radio"
                name={name}
                value={target.value}
                checked={target.value === value}
                disabled={taken}
                onChange={() => onChange(target.value)}
              />
              <span className="sp-visually-hidden">
                {taken && other ? `${target.label}. ${other.says}.` : target.label}
              </span>
              <span className={styles.part} aria-hidden="true">
                {taken ? other?.part : target.value === value ? part : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
