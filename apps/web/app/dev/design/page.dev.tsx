import '@sp/ui/tokens.gallery.css';

import { formatDate, formatMoney, formatUserCode } from '@sp/ui/format';
import { MOTION_COOKIE, motionFromCookie, MOTION_SETTINGS } from '@sp/ui/motion-setting';
import { THEME_COOKIE, themeFromCookie, THEMES } from '@sp/ui/theme';
import {
  breakpoints,
  colorGroups,
  control,
  duration,
  easing,
  games,
  hold,
  move,
  radius,
  scale,
  space,
  typeScale,
  zIndex,
  type ThemeName,
} from '@sp/ui/tokens';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';

import { MAIN_ID, SkipLink } from '../../../chrome/skip-link';
import { readerDateContext } from '../../../lib/reader';
import { ButtonGallery } from './button-gallery';
import { DisplayGallery } from './display-gallery';
import { FormGallery } from './form-gallery';
import { LayerGallery } from './layer-gallery';
import { ProductGallery } from './product-gallery';
import styles from './design.module.css';
import { MotionDemos } from './motion-demos';

/**
 * The design gallery (design 12.7): every token in both themes, side by side. The `.dev.tsx`
 * extension makes it a page only outside production builds (next.config.ts), and a check after
 * each production build proves it is absent there.
 */
export const metadata: Metadata = {
  title: 'Design tokens',
  robots: { index: false, follow: false },
};

const THEME_LABEL = { dark: 'Dark', light: 'Light', system: 'System' } as const;
const MOTION_LABEL = { system: 'System', reduce: 'Reduce', full: 'Full' } as const;

function ColorPanel({ theme }: { theme: ThemeName }) {
  return (
    <section data-theme={theme} className={styles.panel} aria-labelledby={`panel-${theme}`}>
      <h2 id={`panel-${theme}`} className={`t-h2 ${styles.panelTitle}`}>
        {THEME_LABEL[theme]}
      </h2>
      {Object.entries(colorGroups).map(([group, tokens]) => (
        <div key={group} className={styles.group}>
          <h3 className={`t-eyebrow ${styles.groupTitle}`}>{group}</h3>
          <ul className={styles.tokens}>
            {Object.entries(tokens).map(([token, value]) => {
              const name = (value as { name?: Partial<Record<ThemeName, string>> }).name?.[theme];
              return (
                <li key={token} className={styles.token}>
                  <span
                    className={styles.swatch}
                    data-swatch={token}
                    data-token={token}
                    data-hex={value[theme]}
                  />
                  <code className={styles.tokenName}>--sp-{token}</code>
                  <span className={styles.meta}>
                    {value[theme]}
                    {name ? ` · ${name}` : ''}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      <div className={styles.group}>
        <h3 className={`t-eyebrow ${styles.groupTitle}`}>Buttons</h3>
        <ButtonGallery theme={theme} />
      </div>
      <div className={styles.group}>
        <h3 className={`t-eyebrow ${styles.groupTitle}`}>Form controls</h3>
        <FormGallery theme={theme} />
      </div>
      <div className={styles.group}>
        <h3 className={`t-eyebrow ${styles.groupTitle}`}>Status and display</h3>
        <DisplayGallery theme={theme} />
      </div>
      <div className={styles.group}>
        <h3 className={`t-eyebrow ${styles.groupTitle}`}>Money, codes and tables</h3>
        <ProductGallery theme={theme} />
      </div>
      <div className={styles.group}>
        <h3 className={`t-eyebrow ${styles.groupTitle}`}>Game accents</h3>
        <ul className={styles.games}>
          {Object.entries(games).map(([slug, game]) => (
            <li key={slug} data-game={slug} className={styles.game}>
              <div className={styles.wash} data-wash={slug}>
                <span
                  className={styles.swatch}
                  data-swatch="game"
                  data-token={`game:${slug}`}
                  data-hex={game[theme]}
                />
                <p className={`t-h3 ${styles.gameTitle}`}>{game.name}</p>
                <span className={styles.gameRule} />
                <p className={styles.onWash}>Text on the wash</p>
                <p className={styles.onWashSecondary}>
                  {slug} · {game[theme]}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

const rows = (entries: [string, string][]) =>
  entries.map(([name, value]) => (
    <tr key={name}>
      <th scope="row">
        <code>{name}</code>
      </th>
      <td>{value}</td>
    </tr>
  ));

/** Sample figures and dates, formatted for this reader (design 4.3). */
const SAMPLE_CENTS = [120_450n, 762n, 0n, -420n] as const;
const SAMPLE_DATE = new Date('2025-01-12T03:00:00Z');

export default async function DesignGallery() {
  const cookieStore = await cookies();
  const current = themeFromCookie(cookieStore.get(THEME_COOKIE)?.value);
  const motion = motionFromCookie(cookieStore.get(MOTION_COOKIE)?.value);
  const reader = await readerDateContext();
  return (
    <>
      <SkipLink />
      <main id={MAIN_ID} tabIndex={-1} className={styles.page}>
        <header className={styles.header}>
          <div>
            <h1 className={`t-h1 ${styles.title}`}>Design tokens</h1>
            <p className={`t-body ${styles.lede}`}>
              Every token in packages/ui/tokens.ts, in both themes. Not part of production builds.
            </p>
          </div>
          <form method="post" action="/settings/theme" className={styles.themeForm}>
            <input type="hidden" name="returnTo" value="/dev/design" />
            <span className={styles.themeLabel} id="theme-label">
              Page theme
            </span>
            <div role="group" aria-labelledby="theme-label" className={styles.themeButtons}>
              {THEMES.map((theme) => (
                <button
                  key={theme}
                  type="submit"
                  name="theme"
                  value={theme}
                  aria-pressed={current === theme}
                  className={styles.themeButton}
                >
                  {THEME_LABEL[theme]}
                </button>
              ))}
            </div>
          </form>
        </header>

        <div className={styles.panels}>
          <ColorPanel theme="dark" />
          <ColorPanel theme="light" />
        </div>

        <section className={styles.section} aria-labelledby="space-title">
          <h2 id="space-title" className={`t-h2 ${styles.sectionTitle}`}>
            Space, radii and controls
          </h2>
          <ul className={styles.scale}>
            {space.map((s) => (
              <li key={s} className={styles.scaleRow}>
                <code className={styles.tokenName}>--sp-space-{s}</code>
                <span className={styles.bar} data-space={s} />
              </li>
            ))}
          </ul>
          <ul className={styles.shapes}>
            {Object.entries(radius).map(([name, px]) => (
              <li key={name} className={styles.shape} data-radius={name}>
                <code>--sp-radius-{name}</code>
                <span className={styles.meta}>{px}px</span>
              </li>
            ))}
            {Object.entries(control).map(([name, px]) => (
              <li key={name} className={styles.control} data-control={name}>
                <code>--sp-control-{name}</code>
                <span className={styles.meta}>{px}px</span>
              </li>
            ))}
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="type-title">
          <h2 id="type-title" className={`t-h2 ${styles.sectionTitle}`}>
            Type scale
          </h2>
          <ul className={styles.typeList}>
            {Object.entries(typeScale).map(([name, t]) => (
              <li key={name} className={styles.typeRow}>
                <span className={`t-${name}`} data-type={name}>
                  {t.font === 'mono' ? 'MAYA $1,204.50' : 'Play it, share your code'}
                </span>
                <code className={styles.meta}>
                  .t-{name} · {t.size}/{t.lineHeight}, mobile {t.mobileSize}/{t.mobileLineHeight} ·{' '}
                  {t.weight} · {t.tracking}em
                </code>
              </li>
            ))}
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="format-title">
          <h2 id="format-title" className={`t-h2 ${styles.sectionTitle}`}>
            Money and dates
          </h2>
          <p className={`t-body-sm ${styles.meta}`}>
            Formatted on the server for this reader: {reader.locale}, {reader.timeZone}.
          </p>
          <table className={styles.table}>
            <tbody>
              {rows([
                ...SAMPLE_CENTS.map((cents): [string, string] => [
                  `${cents} cents`,
                  formatMoney(cents),
                ]),
                ['762 cents, as a change', formatMoney(762n, { delta: true })],
                ['-420 cents, plain text', formatMoney(-420n, { plain: true })],
                ['12 Jan 2025, 03:00 UTC', formatDate(SAMPLE_DATE, reader)],
                ['user code', formatUserCode('wdjbmjht')],
              ])}
            </tbody>
          </table>
          <p className="t-mono" data-sample="date">
            {formatDate(SAMPLE_DATE, reader)}
          </p>
        </section>

        <section className={styles.section} aria-labelledby="layers-title">
          <h2 id="layers-title" className={`t-h2 ${styles.sectionTitle}`}>
            Layers
          </h2>
          <LayerGallery />
        </section>

        <section className={styles.section} aria-labelledby="micro-title">
          <h2 id="micro-title" className={`t-h2 ${styles.sectionTitle}`}>
            Motion
          </h2>
          <form method="post" action="/settings/motion" className={styles.themeForm}>
            <input type="hidden" name="returnTo" value="/dev/design" />
            <span className={styles.themeLabel} id="motion-label">
              Motion
            </span>
            <div role="group" aria-labelledby="motion-label" className={styles.themeButtons}>
              {MOTION_SETTINGS.map((setting) => (
                <button
                  key={setting}
                  type="submit"
                  name="motion"
                  value={setting}
                  aria-pressed={motion === setting}
                  className={styles.themeButton}
                >
                  {MOTION_LABEL[setting]}
                </button>
              ))}
            </div>
          </form>
          <MotionDemos />
        </section>

        <section className={styles.section} aria-labelledby="motion-title">
          <h2 id="motion-title" className={`t-h2 ${styles.sectionTitle}`}>
            Motion tokens, layers and breakpoints
          </h2>
          <table className={styles.table}>
            <tbody>
              {rows([
                ...Object.entries(duration).map(([n, ms]): [string, string] => [
                  `--sp-dur-${n}`,
                  `${ms}ms`,
                ]),
                ...Object.entries(hold).map(([n, ms]): [string, string] => [
                  `--sp-hold-${n}`,
                  `${ms}ms`,
                ]),
                ...Object.entries(easing).map(([n, p]): [string, string] => [
                  `--sp-ease-${n}`,
                  `cubic-bezier(${p.join(', ')})`,
                ]),
                ...move.map((m): [string, string] => [`--sp-move-${m}`, `${m}px`]),
                ...Object.entries(scale).map(([n, v]): [string, string] => [
                  `--sp-${n}-scale`,
                  String(v),
                ]),
                ...Object.entries(zIndex).map(([n, z]): [string, string] => [
                  `--sp-z-${n}`,
                  String(z),
                ]),
                ...Object.entries(breakpoints).map(([n, px]): [string, string] => [
                  n,
                  `from ${px}px`,
                ]),
              ])}
            </tbody>
          </table>
        </section>
      </main>
    </>
  );
}
