/**
 * Where streamers can live and be paid (plan 7.4, Creator Terms 3.6 and 16), as ISO 3166-1 codes.
 */

/** Every country and territory that people live in, with Kosovo, whose code the banks use. */
export const COUNTRIES: readonly string[] = [
  ...['AD', 'AE', 'AF', 'AG', 'AI', 'AL', 'AM', 'AO', 'AR', 'AS', 'AT', 'AU', 'AW', 'AX', 'AZ'],
  ...['BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BQ', 'BR'],
  ...['BS', 'BT', 'BW', 'BY', 'BZ', 'CA', 'CC', 'CD', 'CF', 'CG', 'CH', 'CI', 'CK', 'CL', 'CM'],
  ...['CN', 'CO', 'CR', 'CU', 'CV', 'CW', 'CX', 'CY', 'CZ', 'DE', 'DJ', 'DK', 'DM', 'DO', 'DZ'],
  ...['EC', 'EE', 'EG', 'EH', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FK', 'FM', 'FO', 'FR', 'GA', 'GB'],
  ...['GD', 'GE', 'GF', 'GG', 'GH', 'GI', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GT', 'GU', 'GW'],
  ...['GY', 'HK', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IM', 'IN', 'IO', 'IQ', 'IR', 'IS'],
  ...['IT', 'JE', 'JM', 'JO', 'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KP', 'KR', 'KW', 'KY'],
  ...['KZ', 'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV', 'LY', 'MA', 'MC', 'MD'],
  ...['ME', 'MF', 'MG', 'MH', 'MK', 'ML', 'MM', 'MN', 'MO', 'MP', 'MQ', 'MR', 'MS', 'MT', 'MU'],
  ...['MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NC', 'NE', 'NF', 'NG', 'NI', 'NL', 'NO', 'NP', 'NR'],
  ...['NU', 'NZ', 'OM', 'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM', 'PN', 'PR', 'PS', 'PT'],
  ...['PW', 'PY', 'QA', 'RE', 'RO', 'RS', 'RU', 'RW', 'SA', 'SB', 'SC', 'SD', 'SE', 'SG', 'SH'],
  ...['SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV', 'SX', 'SY', 'SZ', 'TC'],
  ...['TD', 'TG', 'TH', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ', 'UA'],
  ...['UG', 'US', 'UY', 'UZ', 'VA', 'VC', 'VE', 'VG', 'VI', 'VN', 'VU', 'WF', 'WS', 'XK', 'YE'],
  ...['YT', 'ZA', 'ZM', 'ZW'],
];

/**
 * Where an account has an IBAN: the countries of the IBAN registry, and the territories that use the
 * one of France, the UK or Finland.
 */
export const IBAN_COUNTRIES: ReadonlySet<string> = new Set([
  ...['AD', 'AE', 'AL', 'AT', 'AZ', 'BA', 'BE', 'BG', 'BH', 'BI', 'BR', 'BY', 'CH', 'CR', 'CY'],
  ...['CZ', 'DE', 'DJ', 'DK', 'DO', 'EE', 'EG', 'ES', 'FI', 'FK', 'FO', 'FR', 'GB', 'GE', 'GI'],
  ...['GL', 'GR', 'GT', 'HN', 'HR', 'HU', 'IE', 'IL', 'IQ', 'IS', 'IT', 'JO', 'KW', 'KZ', 'LB'],
  ...['LC', 'LI', 'LT', 'LU', 'LV', 'LY', 'MC', 'MD', 'ME', 'MK', 'MN', 'MR', 'MT', 'MU', 'NI'],
  ...['NL', 'NO', 'OM', 'PK', 'PL', 'PS', 'PT', 'QA', 'RO', 'RS', 'RU', 'SA', 'SC', 'SD', 'SE'],
  ...['SI', 'SK', 'SM', 'SO', 'ST', 'SV', 'TL', 'TN', 'TR', 'UA', 'VA', 'VG', 'XK', 'YE'],
  ...['AX', 'BL', 'GF', 'GG', 'GP', 'IM', 'JE', 'MF', 'MQ', 'NC', 'PF', 'PM', 'RE', 'WF', 'YT'],
]);

/**
 * Countries of the registry whose banks do not all give their customers an IBAN, as far as we could find
 * out: there a SWIFT code with an account number will do as well.
 */
export const IBAN_NOT_ALWAYS: ReadonlySet<string> = new Set(['HN', 'MN', 'NI', 'SV', 'YE']);

/** Where an account has a routing number as in the US: the country and its territories. */
export const US_ACCOUNT_COUNTRIES: ReadonlySet<string> = new Set([
  ...['US', 'AS', 'GU', 'MP', 'PR', 'VI'],
]);

/**
 * Where we cannot send money because of sanctions law (Creator Terms 3.6): neither to somebody who
 * lives there nor to a bank there. Proposed, for the lawyer and our bank (O8) to confirm.
 */
export const NO_PAYOUT_COUNTRIES: ReadonlySet<string> = new Set([
  ...['BY', 'CU', 'IR', 'KP', 'RU', 'SY'],
]);
