import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postcss, { type AtRule, type Container, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

import { generate, renderCss, staleOutputs } from '../scripts/build-tokens';
import { emailColors, emailFonts } from '../tokens.email';
import { duration, easing, games, themeColors, typeScale } from '../tokens';

const root = join(import.meta.dirname, '..', '..', '..');

/** Selector, inside any at-rule, mapped to its custom properties, values in one spacing. */
function declarations(css: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  const norm = (text: string) => text.replace(/\s+/g, ' ').replace(/'/g, '"').trim();
  const walk = (container: Container, context: string) => {
    container.each((node) => {
      if (node.type === 'atrule') {
        const at = node as AtRule;
        walk(at, `${context}@${at.name} ${norm(at.params)} `);
      } else if (node.type === 'rule') {
        const rule = node as Rule;
        const key = context + norm(rule.selectors.join(', '));
        const map = out.get(key) ?? new Map<string, string>();
        rule.walkDecls((decl) => {
          map.set(decl.prop, norm(decl.value));
        });
        out.set(key, map);
      }
    });
  };
  walk(postcss.parse(css), '');
  return out;
}

describe('the token pipeline (design 12.1, Appendix A)', () => {
  it('has generated files that match tokens.ts', async () => {
    // Fails when tokens.ts changed and `pnpm --filter @sp/ui tokens` was not run.
    expect(await staleOutputs()).toEqual([]);
  });

  it('notices a stale or missing output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-tokens-'));
    try {
      for (const [file, content] of Object.entries(generate())) {
        await writeFile(join(dir, file), content);
      }
      expect(await staleOutputs(dir)).toEqual([]);
      await writeFile(join(dir, 'tokens.css'), renderCss().replace('#FFD23F', '#FFD240'));
      await rm(join(dir, 'tokens.engine.json'));
      expect(await staleOutputs(dir)).toEqual(['tokens.css', 'tokens.engine.json']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('declares every token of Appendix A, with the same value, in the same place', async () => {
    const design = await readFile(join(root, 'docs', 'design.md'), 'utf8');
    const appendix = design.slice(design.indexOf('## Appendix A. Token file'));
    const block = /```css\n([\s\S]+?)```/.exec(appendix)?.[1] ?? '';
    const expected = declarations(block);
    const generated = declarations(await readFile(join(root, 'packages/ui/tokens.css'), 'utf8'));
    expect(expected.size).toBeGreaterThan(10);
    for (const [selector, props] of expected) {
      expect({ selector, props: Object.fromEntries(generated.get(selector) ?? []) }).toEqual({
        selector,
        props: Object.fromEntries(props),
      });
    }
    // The system theme (12.3) repeats the light theme and its game accents under the OS query.
    const system = '@media (prefers-color-scheme: light) ';
    expect(generated.get(`${system}[data-theme="system"]`)).toEqual(
      generated.get('[data-theme="light"]'),
    );
    for (const slug of Object.keys(games)) {
      expect(generated.get(`${system}[data-theme="system"] [data-game="${slug}"]`)).toEqual(
        generated.get(`[data-theme="light"] [data-game="${slug}"]`),
      );
    }
    // Nothing else beyond the appendix.
    const extra = [...generated.keys()].filter(
      (key) => !expected.has(key) && !key.startsWith(system),
    );
    expect(extra).toEqual([]);
  });

  it('holds the type scale of design 4.2, row by row', async () => {
    const design = await readFile(join(root, 'docs', 'design.md'), 'utf8');
    const table = design.slice(
      design.indexOf('### 4.2 Type scale'),
      design.indexOf('### 4.3 Rules'),
    );
    const rows = [
      ...table.matchAll(
        /^\| `([a-z0-9-]+)` \| (Sans|Mono) \| (\d+) \/ (\d+) \| (\d+) \/ (\d+) \| (\d+) \| ([-0-9.]+)(?:em)?(, uppercase)? \|/gm,
      ),
    ];
    expect(rows.map((row) => row[1])).toEqual(Object.keys(typeScale));
    for (const row of rows) {
      const [
        ,
        name,
        font,
        size,
        lineHeight,
        mobileSize,
        mobileLineHeight,
        weight,
        tracking,
        upper,
      ] = row;
      expect({ name, ...typeScale[name as keyof typeof typeScale] }).toEqual({
        name,
        font: font === 'Mono' ? 'mono' : 'sans',
        size: Number(size),
        lineHeight: Number(lineHeight),
        mobileSize: Number(mobileSize),
        mobileLineHeight: Number(mobileLineHeight),
        weight: Number(weight),
        tracking: Number(tracking),
        ...(upper ? { uppercase: true } : {}),
      });
    }
  });

  it('gives emails resolved hex values, never variables', () => {
    expect(emailColors.light).toEqual(themeColors('light'));
    expect(emailColors.dark).toEqual(themeColors('dark'));
    expect(JSON.stringify(emailColors)).not.toContain('var(');
    // The light email palette the brief lists (10.1).
    expect([
      emailColors.light.bg,
      emailColors.light['surface-1'],
      emailColors.light.text,
      emailColors.light['text-2'],
      emailColors.light['text-3'],
      emailColors.light.border,
      emailColors.light.link,
    ]).toEqual(['#F6F5F2', '#FFFFFF', '#15181C', '#454B53', '#5A6068', '#DAD7D0', '#6E5300']);
    expect(emailFonts.sans).toBe(
      '"Familjen Grotesk", -apple-system, "Segoe UI", Helvetica, Arial, sans-serif',
    );
    expect(emailFonts.mono).toBe('"JetBrains Mono", SFMono-Regular, Menlo, Consolas, monospace');
  });

  it('gives the engines floats, seconds and control points at the 1080p reference', async () => {
    const engine = JSON.parse(
      await readFile(join(root, 'packages/ui/tokens.engine.json'), 'utf8'),
    ) as {
      reference: { width: number; height: number };
      color: Record<'dark' | 'light', Record<string, { hex: string; rgba: number[] }>>;
      overlay: { panel: { hex: string; rgba: number[] } };
      badge: { panelOpacity: { min: number; default: number } };
      duration: Record<string, number>;
      easing: Record<string, number[]>;
      type: Record<string, { size: number; lineHeight: number; weight: number }>;
    };
    expect(engine.reference).toEqual({ width: 1920, height: 1080 });
    expect(engine.color.dark.accent).toEqual({ hex: '#FFD23F', rgba: [1, 0.8235, 0.2471, 1] });
    expect(engine.color.light.bg?.hex).toBe('#F6F5F2');
    expect(engine.overlay.panel).toEqual({ hex: '#0E1013', rgba: [0.0549, 0.0627, 0.0745, 0.92] });
    expect(engine.badge.panelOpacity).toMatchObject({ min: 0.8, default: 0.9 });
    expect(engine.duration.m).toBe(duration.m / 1000);
    expect(engine.easing.snap).toEqual([...easing.snap]);
    expect(engine.type['mono-xl']).toMatchObject({ size: 32, lineHeight: 40, weight: 500 });
    for (const theme of ['dark', 'light'] as const) {
      for (const [token, value] of Object.entries(engine.color[theme])) {
        const rgb = [1, 3, 5].map((i) => parseInt(value.hex.slice(i, i + 2), 16) / 255);
        expect({ token, rgb: value.rgba.slice(0, 3) }).toEqual({
          token,
          rgb: rgb.map((c) => Math.round(c * 10_000) / 10_000),
        });
      }
    }
  });
});
