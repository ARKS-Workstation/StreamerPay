import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EMAIL_FONT_FILES } from '@sp/emails';
import { describe, expect, it } from 'vitest';

import nextConfig from './next.config';

const SERVED = join(import.meta.dirname, 'public', 'email-fonts');
const SOURCE = join(import.meta.dirname, '..', '..', 'packages', 'ui', 'fonts');

describe('the fonts emails name (design 10.1)', () => {
  it('serves every file the templates name, each an exact copy of the design system’s', () => {
    const served = readdirSync(SERVED).sort();
    for (const file of Object.values(EMAIL_FONT_FILES)) expect(served).toContain(file);
    for (const file of served) {
      expect({
        file,
        same: readFileSync(join(SERVED, file)).equals(readFileSync(join(SOURCE, file))),
      }).toEqual({ file, same: true });
    }
    // The licence travels with the copies (packages/ui/fonts/README.md).
    expect(served).toEqual(
      expect.arrayContaining(['OFL-FamiljenGrotesk.txt', 'OFL-JetBrainsMono.txt']),
    );
  });

  it('lets a mail client on any origin load them, and cache them', async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const fonts = rules.find((rule) => rule.source === '/email-fonts/:file');
    expect(fonts?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Access-Control-Allow-Origin', value: '*' },
        { key: 'Cache-Control', value: 'public, max-age=604800' },
      ]),
    );
  });
});
