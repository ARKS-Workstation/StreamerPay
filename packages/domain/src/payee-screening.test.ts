import { describe, expect, it } from 'vitest';

import { listScreener } from './payee-screening';

const country = 'SE';

describe('checking a payee’s name against a list (plan 7.4, Creator Terms 16.5)', () => {
  const screener = listScreener(['DOE, John Michael', 'MÜLLER-KRANZ, Åsa', 'Taliban', '  ']);
  const result = async (name: string) => (await screener.check({ name, country })).result;

  it('finds somebody by the words of their name, whatever their order, case and accents', async () => {
    for (const name of [
      'John Doe',
      'doe john',
      'John Michael Doe',
      'Dr John Michael Doe',
      'Asa Muller Kranz',
    ])
      expect(await result(name), name).toBe('match');
    expect(await screener.check({ name: 'John Doe', country })).toEqual({
      result: 'match',
      listed: 'DOE, John Michael',
    });
  });

  it('lets everybody else through: one word in common is not enough', async () => {
    for (const name of ['Jane Doe', 'John Smith', 'Åsa Lind', 'Doe', 'Taliban Rugs', 'Maya Lind'])
      expect(await result(name), name).toBe('clear');
    expect(await result('Taliban')).toBe('match');
  });

  it('never calls somebody checked while there is no list', async () => {
    expect(await listScreener([]).check({ name: 'Maya Lind', country })).toEqual({
      result: 'by_hand',
    });
    expect(await listScreener(['', ', ']).check({ name: 'Maya Lind', country })).toEqual({
      result: 'by_hand',
    });
  });
});
