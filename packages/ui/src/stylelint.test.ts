import { join } from 'node:path';

import stylelint from 'stylelint';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');
const configFile = join(root, 'stylelint.config.mjs');

/** The rules a stylesheet breaks, from the repository's stylelint config. */
async function broken(code: string, file = 'apps/web/app/page.module.css'): Promise<string[]> {
  const { results } = await stylelint.lint({
    code,
    codeFilename: join(root, file),
    configFile,
    configBasedir: root,
  });
  return (results[0]?.warnings ?? []).map((warning) => warning.rule).sort();
}

describe('stylesheet guardrails (design 2.5, 6.3, 12.7)', () => {
  it('refuses raw colour values outside the token files', async () => {
    expect(await broken('.a { color: #EEF0F2; }')).toEqual(['color-no-hex']);
    expect(await broken('.a { color: white; }')).toEqual(['color-named']);
    for (const fn of ['rgb(0 0 0)', 'rgba(0, 0, 0, 0.5)', 'hsl(0 0% 0%)', 'oklch(0.8 0.1 90)']) {
      expect(await broken(`.a { color: ${fn}; }`)).toEqual(['function-disallowed-list']);
    }
    // Tokens, color-mix over tokens and transparent are fine.
    expect(
      await broken(
        '.a { color: var(--sp-text); background: color-mix(in srgb, var(--sp-info) 14%, var(--sp-surface-1)); border-color: transparent; }',
      ),
    ).toEqual([]);
    // The token stylesheet is where the values live.
    expect(await broken('.a { color: #EEF0F2; }', 'packages/ui/tokens.css')).toEqual([]);
  });

  it('refuses transition: all, and a transition that names no property', async () => {
    expect(await broken('.a { transition: all 160ms; }')).toEqual(['sp/animated-properties']);
    expect(await broken('.a { transition-property: all; }')).toEqual(['sp/animated-properties']);
    expect(await broken('.a { transition: var(--sp-dur-s) ease; }')).toEqual([
      'sp/animated-properties',
    ]);
  });

  it('makes keyframes travel and scale through the motion tokens', async () => {
    expect(
      await broken('@keyframes a { from { transform: translateY(8px); } to { opacity: 1; } }'),
    ).toEqual(['sp/motion-tokens']);
    expect(await broken('@keyframes b { from { transform: scale(0.97); } }')).toEqual([
      'sp/motion-tokens',
    ]);
    expect(
      await broken(
        [
          '@keyframes c { from { transform: translateY(calc(-1 * var(--sp-move-12))) scale(var(--sp-milestone-scale)); } to { transform: scale(1); } }',
          '@keyframes d { to { transform: translateX(100%); } }',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('lets transitions and animations touch only transform, opacity and colours', async () => {
    expect(await broken('.a { transition: width var(--sp-dur-s); }')).toEqual([
      'sp/animated-properties',
    ]);
    expect(await broken('.a { transition: transform var(--sp-dur-s), box-shadow 160ms; }')).toEqual(
      ['sp/animated-properties'],
    );
    expect(await broken('@keyframes grow { from { height: 0; } to { height: 10px; } }')).toEqual([
      'sp/animated-properties',
      'sp/animated-properties',
    ]);
    expect(
      await broken(
        [
          '.a { transition: transform var(--sp-dur-s) var(--sp-ease-standard), opacity var(--sp-dur-s); }',
          '.b { transition: color 160ms cubic-bezier(0.2, 0, 0, 1), background-color 160ms, border-color 160ms; }',
          '.c { transition-property: transform, opacity; transition: none; }',
          '@keyframes in { from { opacity: 0; transform: scale(var(--sp-enter-scale)); animation-timing-function: linear; } to { opacity: 1; } }',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});
