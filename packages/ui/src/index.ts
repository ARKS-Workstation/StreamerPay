/**
 * @sp/ui: the design system (docs/design.md): tokens, colour maths and the copy rules. The token
 * outputs are imported by path: `@sp/ui/tokens.css`, `@sp/ui/tokens.email`,
 * `@sp/ui/tokens.engine.json`.
 */
export * from '../tokens';
export {
  composite,
  contrastRatio,
  hexToRgb,
  hueDistance,
  relativeLuminance,
  rgbToHex,
  toFloats,
  toOklch,
  type Rgb,
} from './color';
export { BANNED_PHRASES, copyProblems, SALES_QUALIFIER, sentences } from './copy';
export {
  DEFAULT_THEME,
  THEME_COOKIE,
  themeCookie,
  themeFromCookie,
  THEMES,
  type ThemeSetting,
} from './theme';
export {
  DEFAULT_LOCALE,
  DEFAULT_TIME_ZONE,
  formatDate,
  formatMoney,
  formatUserCode,
  localeFromAcceptLanguage,
  TIME_ZONE_COOKIE,
  timeZoneFromCookie,
  type DateContext,
  type MoneyOptions,
} from './format';
