import { expect, it, vi } from 'vitest';

it('@sp/domain loads without the game API’s schemas', async () => {
  for (const heavy of ['@sp/api-contract', 'typebox', 'typebox/value']) {
    vi.doMock(heavy, () => {
      throw new Error('put it in @sp/domain/game: the web app loads @sp/domain on every page');
    });
  }
  await expect(import('./index')).resolves.toHaveProperty('createLogger');
});
