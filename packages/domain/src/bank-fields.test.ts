import { describe, expect, it } from 'vitest';

import {
  accountNumberOf,
  bicOf,
  ibanOf,
  PAYEE_NAME_MAX,
  payeeNameOf,
  routingNumberOf,
  usAccountNumberOf,
} from './bank-fields';

describe('the fields of a bank account, as somebody types them (design 7.3)', () => {
  it('takes an IBAN as it stands on paper, and finds a wrong digit or two that changed places', () => {
    for (const typed of [
      'SE45 5000 0000 0583 9825 7466',
      'iban: SE4550000000058398257466'.slice(6),
    ])
      expect(ibanOf(typed)).toBe('SE4550000000058398257466');
    expect(ibanOf('IBAN DE89 3704 0044 0532 0130 00')).toBe('DE89370400440532013000');
    for (const wrong of [
      'SE45 5000 0000 0583 9825 7467',
      'SE45 5000 0000 0583 9825 7646',
      'SE45 5000',
      '5000 0000 0583 9825 7466',
      '',
    ])
      expect(ibanOf(wrong), wrong).toBeNull();
  });

  it('takes a US routing number by its check digit, and an account of 4 to 17 digits', () => {
    expect(routingNumberOf('021000021')).toBe('021000021');
    for (const wrong of ['021000022', '000000000', '02100002', '0210000211', 'ABCDEFGHI'])
      expect(routingNumberOf(wrong), wrong).toBeNull();
    expect(usAccountNumberOf('1234-5678 90')).toBe('1234567890');
    for (const wrong of ['123', '123456789012345678', '12A4'])
      expect(usAccountNumberOf(wrong), wrong).toBeNull();
  });

  it('takes a SWIFT code with or without its branch, and any country’s account number', () => {
    expect(bicOf('citi jpjt')).toBe('CITIJPJT');
    expect(bicOf('ROYCCAT2XXX')).toBe('ROYCCAT2XXX');
    for (const wrong of ['CITIJPJ', 'CITIJPJTXX', '1234567'])
      expect(bicOf(wrong), wrong).toBeNull();
    expect(accountNumberOf('003-12345 678')).toBe('00312345678');
    expect(accountNumberOf('12')).toBeNull();
  });

  it('takes a name in any script on one line, and nothing that is not one', () => {
    expect(payeeNameOf('  Zoë   Ångström-O’Neill ')).toBe('Zoë Ångström-O’Neill');
    expect(payeeNameOf('山田 太郎')).toBe('山田 太郎');
    expect(payeeNameOf('7 Seas Ltd')).toBe('7 Seas Ltd');
    for (const wrong of ['', 'M', '12345', 'Ma\u200bya\u0007', 'x'.repeat(PAYEE_NAME_MAX + 1)])
      expect(payeeNameOf(wrong), wrong).toBeNull();
  });
});
