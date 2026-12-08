import '@sp/ui/tokens.gallery.css';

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

import styles from './design.module.css';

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

function ColorPanel({ theme }: { theme: ThemeName }) {
  return (
    <section data-theme={theme} className={styles.panel} aria-labelledby={`panel-${theme}`}>
      <h2 id={`panel-${theme}`} className={styles.panelTitle}>
        {THEME_LABEL[theme]}
      </h2>
      {Object.entries(colorGroups).map(([group, tokens]) => (
        <div key={group} className={styles.group}>
          <h3 className={styles.groupTitle}>{group}</h3>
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
        <h3 className={styles.groupTitle}>Game accents</h3>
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
                <p className={styles.gameTitle}>{game.name}</p>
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

export default async function DesignGallery() {
  const current = themeFromCookie((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>Design tokens</h1>
          <p className={styles.lede}>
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
        <h2 id="space-title" className={styles.sectionTitle}>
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
        <h2 id="type-title" className={styles.sectionTitle}>
          Type scale
        </h2>
        <table className={styles.table}>
          <tbody>
            {rows(
              Object.entries(typeScale).map(([name, t]) => [
                name,
                `${t.font} ${t.size}/${t.lineHeight} (mobile ${t.mobileSize}/${t.mobileLineHeight}), ${t.weight}, ${t.tracking}em`,
              ]),
            )}
          </tbody>
        </table>
      </section>

      <section className={styles.section} aria-labelledby="motion-title">
        <h2 id="motion-title" className={styles.sectionTitle}>
          Motion, layers and breakpoints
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
  );
}
