import type { GameRequirements } from '@sp/db';

import styles from './game-page.module.css';

const FIELDS = [
  ['os', 'System'],
  ['processor', 'Processor'],
  ['memory', 'Memory'],
  ['graphics', 'Graphics'],
  ['storage', 'Storage'],
] as const satisfies readonly (readonly [keyof GameRequirements, string])[];

export const PLATFORM_NAME: Record<GameRequirements['platform'], string> = {
  windows: 'Windows',
  mac: 'macOS',
};
const LEVEL_NAME: Record<GameRequirements['level'], string> = {
  minimum: 'Minimum',
  recommended: 'Recommended',
};

const list = new Intl.ListFormat('en-US', { type: 'conjunction' });

/** The fields nobody has filled in yet, as a sentence: "Processor and storage to come." */
export function stillToCome(levels: readonly GameRequirements[]): string | null {
  const missing = FIELDS.filter(([field]) => levels.every((level) => level[field] === null));
  if (missing.length === 0) return null;
  const names = missing.map(([, name], index) => (index === 0 ? name : name.toLowerCase()));
  return `${list.format(names)} to come before launch.`;
}

/**
 * What a computer needs to run the game (design 7.3), a table per platform: minimum, and
 * recommended when the game's team gives it. What is not known yet is said in one line instead of
 * a row of blanks.
 */
export function Requirements({
  requirements,
  preLaunch,
}: {
  requirements: readonly GameRequirements[];
  preLaunch: boolean;
}) {
  const platforms = [...new Set(requirements.map((r) => r.platform))];
  return (
    <div className={styles.requirements}>
      {platforms.map((platform) => {
        const levels = requirements.filter((r) => r.platform === platform);
        const rows = FIELDS.filter(([field]) => levels.some((level) => level[field] !== null));
        const missing = preLaunch ? stillToCome(levels) : null;
        return (
          <div key={platform} className={styles.platform}>
            <table className={styles.table} data-requirements={platform}>
              <caption className="sp-visually-hidden">
                {`What ${PLATFORM_NAME[platform]} needs to run it`}
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="t-label">
                    {PLATFORM_NAME[platform]}
                  </th>
                  {levels.map(({ level }) => (
                    <th key={level} scope="col" className="t-label">
                      {LEVEL_NAME[level]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(([field, name]) => (
                  <tr key={field}>
                    <th scope="row" className="t-body">
                      {name}
                    </th>
                    {levels.map((level) => (
                      <td key={level.level} className="t-body">
                        {level[field] ?? 'To come'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {missing ? <p className={`t-body-sm ${styles.toCome}`}>{missing}</p> : null}
          </div>
        );
      })}
    </div>
  );
}
