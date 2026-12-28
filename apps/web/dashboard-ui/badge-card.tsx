'use client';

import type { BadgeSettings } from '@sp/db';
import {
  Button,
  PositionPicker,
  SegmentedControl,
  Switch,
  type PositionTarget,
} from '@sp/ui/components';
import { reducedMotion } from '@sp/ui/motion-setting';
import { useEffect, useRef, useState } from 'react';

import styles from './live-tools.module.css';
import { saveBadge } from './save-setting';
import { useSetting } from './use-setting';

type Corner = NonNullable<BadgeSettings['corner']>;

const CORNERS: readonly PositionTarget<Corner>[] = [
  { value: 'top_left', label: 'Top left', row: 'top', column: 'left' },
  { value: 'top_right', label: 'Top right', row: 'top', column: 'right' },
  { value: 'bottom_left', label: 'Bottom left', row: 'bottom', column: 'left' },
  { value: 'bottom_right', label: 'Bottom right', row: 'bottom', column: 'right' },
];

const SIZES = [
  { value: 'S', label: 'Small' },
  { value: 'M', label: 'Medium' },
  { value: 'L', label: 'Large' },
] as const satisfies readonly { value: BadgeSettings['size']; label: string }[];

/** From the least that keeps the words readable over any game (design 2.4) to a solid panel. */
const OPACITIES = ['80', '85', '90', '95', '100'].map((value) => ({ value, label: `${value}%` }));

/** A code longer than this needs more room up close. */
const LONG_CODE = 12;

/** How long the border stays lit when somebody buys (design 6.2). */
const FLASH_MS = 600;

/**
 * The badge in the corner of the games that a streamer plays with their free copy (plan 9.6, P15;
 * design 7.2, 8.4), drawn where it will stand and up close. Everything is saved as it is changed.
 */
export function BadgeCard({
  code,
  words,
  settings,
}: {
  code: string;
  /** What stands on it beside the code; none of it is the game's own. */
  words: { label: string; site: string; tag: string };
  settings: BadgeSettings;
}) {
  const [enabled, chooseEnabled] = useSetting(settings.enabled, (next) =>
    saveBadge({ enabled: next }),
  );
  const [corner, chooseCorner] = useSetting(settings.corner, (next) => saveBadge({ corner: next }));
  const [size, chooseSize] = useSetting(settings.size, (next) => saveBadge({ size: next }));
  const [opacity, chooseOpacity] = useSetting(settings.opacity, (next) =>
    saveBadge({ opacity: next }),
  );
  const [flash, chooseFlash] = useSetting(settings.saleFlash, (next) =>
    saveBadge({ saleFlash: next }),
  );
  const [lit, setLit] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  /** Switched on, it shows once what will happen, unless they want less motion. */
  const flashOnce = (on: boolean) => {
    chooseFlash(on);
    clearTimeout(timer.current);
    setLit(on && !reducedMotion());
    if (on) timer.current = setTimeout(() => setLit(false), FLASH_MS);
  };

  const badge = (part: 'badge' | 'close-up') => (
    <span
      className={styles.badge}
      data-part={part}
      data-size={size}
      data-opacity={opacity}
      data-lit={lit ? '' : undefined}
    >
      <span className={styles.pixel} />
      <span>{words.label}</span>
      <span className={styles.badgeCode}>{code}</span>
      <span>{words.site}</span>
      <span className={styles.tag}>{words.tag}</span>
    </span>
  );
  const placed = enabled ? badge('badge') : null;

  return (
    <div className={styles.tool} data-badge-card="">
      <Switch label="Show the badge" checked={enabled} onCheckedChange={chooseEnabled} />
      <div className={styles.split}>
        <div className={styles.picture}>
          <PositionPicker<Corner>
            label="Where the badge shows"
            targets={CORNERS}
            value={corner}
            onChange={chooseCorner}
            part={placed}
            rest={placed}
          />
          <div className={styles.choice}>
            <p className={`t-body-sm ${styles.quiet}`}>
              {!enabled
                ? 'No game shows it while it’s off.'
                : corner === null
                  ? 'Each game picks the corner where its own screen has room. Pick one to have it there in every game.'
                  : 'It stands there in every game.'}
            </p>
            {corner === null ? null : (
              <Button size="sm" onClick={() => chooseCorner(null)}>
                Let each game pick
              </Button>
            )}
          </div>
          {enabled ? (
            <div className={styles.choice} aria-hidden="true">
              <span className="t-label">Up close</span>
              <div
                className={styles.closeUp}
                data-theme="dark"
                data-long={code.length > LONG_CODE ? '' : undefined}
              >
                {badge('close-up')}
              </div>
            </div>
          ) : null}
        </div>
        <div className={styles.choices}>
          <SegmentedControl<BadgeSettings['size']>
            label="Size"
            showLabel
            labelSize="label"
            fill
            name="badge-size"
            options={SIZES}
            value={size}
            onChange={chooseSize}
          />
          <SegmentedControl<string>
            label="Background"
            showLabel
            labelSize="label"
            fill
            name="badge-opacity"
            options={OPACITIES}
            value={String(opacity)}
            onChange={(next) => chooseOpacity(Number(next))}
          />
          <Switch
            label="Flash on a sale"
            note="Its border lights up for a moment when someone buys with your code. It never shows an amount."
            checked={flash}
            onCheckedChange={flashOnce}
          />
        </div>
      </div>
    </div>
  );
}
