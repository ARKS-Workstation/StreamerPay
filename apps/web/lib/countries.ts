const names = new Intl.DisplayNames('en', { type: 'region' });

/** A country's English name, from its two letters. */
export const countryName = (code: string): string => names.of(code) ?? code;
