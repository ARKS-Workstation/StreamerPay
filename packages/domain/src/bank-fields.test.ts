import { describe, expect, it } from 'vitest';

import {
  accountNumberOf,
  bicOf,
  ibanOf,
  isWholeIban,
  PAYEE_NAME_MAX,
  payeeNameOf,
  routingNumberOf,
  usAccountNumberOf,
} from './bank-fields';

describe('the fields of a bank account, as somebody types them (design 7.3)', () => {
  it('takes an IBAN as it stands on paper, and finds a wrong digit or two that changed places', () => {
    for (const typed of [
      'SE45 5000 0000 0583 9825 7466',
      'iban: SE4550000000058398257466',
      // As it comes out of a PDF or a web page: marks that nobody sees, and other spaces.
      '\u200eSE45\u00a05000\u202f0000\u20600583 9825 74\u00ad66\ufeff',
    ])
      expect(ibanOf(typed), typed).toBe('SE4550000000058398257466');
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

  it('knows how long an IBAN is, since its check digits miss a digit too few now and then', () => {
    expect(isWholeIban('SE4550000000058398257466')).toBe(true);
    // Norway has the shortest, and Russia the longest.
    expect(isWholeIban('NO9386011117947')).toBe(true);
    expect(isWholeIban('RU0204452560040702810412345678901')).toBe(true);
    for (let digits = 0, found = 0; found < 20; digits += 1) {
      const iban = `SE${String(digits % 100).padStart(2, '0')}5000000005839${String(digits).padStart(6, '0')}`;
      if (!ibanOf(iban)) continue;
      found += 1;
      expect(isWholeIban(iban), iban).toBe(false);
    }
    // A country that is not in our list of them is left to the check digits.
    expect(isWholeIban('XX00123456789012345')).toBe(true);
  });

  it('reads the letters and digits of a Japanese or an Arabic keyboard, and any dash', () => {
    expect(accountNumberOf('１２３４５６７')).toBe('1234567');
    expect(bicOf('ＢＯＴＫＪＰＪＴ')).toBe('BOTKJPJT');
    expect(ibanOf('SA٠٣ ٨٠٠٠ ٠٠٠٠ ٦٠٨٠ ١٠١٦ ٧٥١٩')).toBe('SA0380000000608010167519');
    expect(accountNumberOf('۱۲۳۴۵۶۷۸۹۰')).toBe('1234567890');
    // Dashes that do not break a line, long ones, and a minus.
    expect(accountNumberOf('003\u201112345\u2013678\u22129')).toBe('003123456789');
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
    // Typed with signs that nobody sees, as Persian often is: the letters are the name.
    expect(payeeNameOf('رضا\u200cپور')).toBe('رضاپور');
    expect(payeeNameOf('\u202aMaya\u202c Lind\ufeff')).toBe('Maya Lind');
    for (const wrong of [
      '',
      'M',
      '12345',
      'Maya\u0007',
      'Maya; Lind',
      '\u200b\u200b\u200b',
      'x'.repeat(PAYEE_NAME_MAX + 1),
    ])
      expect(payeeNameOf(wrong), wrong).toBeNull();
  });
});
