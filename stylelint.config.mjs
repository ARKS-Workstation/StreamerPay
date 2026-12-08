/**
 * The stylesheet guardrails of design 12.7: no raw colour outside the token files (tokens only,
 * 2.5), and transitions and animations only on transform, opacity and colours, never `all` (6.3).
 */
const RAW_COLOR_FUNCTIONS = [
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
];

export default {
  plugins: ['./packages/ui/stylelint-plugin.mjs'],
  ignoreFiles: ['**/node_modules/**', '**/.next/**', '**/dist/**', '**/coverage/**'],
  rules: {
    'color-no-hex': true,
    'color-named': 'never',
    'function-disallowed-list': RAW_COLOR_FUNCTIONS,
    'sp/animated-properties': true,
    'sp/motion-tokens': true,
  },
  overrides: [
    {
      // The generated token stylesheet is where the colour values live.
      files: ['packages/ui/tokens*.css'],
      rules: { 'color-no-hex': null, 'color-named': null, 'function-disallowed-list': null },
    },
    {
      // Platform sign-in buttons wear each brand's own colours, as its rules require (design 7.2).
      files: ['packages/ui/src/components/brand/*.css'],
      rules: { 'color-no-hex': null },
    },
  ],
};
