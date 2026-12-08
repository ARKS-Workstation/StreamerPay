# @sp/ui

The design system of `docs/design.md`, which is the authority on look, voice and motion.

| Part                                    | What                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `tokens.ts`                             | Every token: colours per theme, game accents, type, space, shape, motion. Edit here, then run `pnpm --filter @sp/ui tokens` |
| `tokens.css`                            | Generated custom properties (Appendix A), with the System theme and reduced-motion blocks                                   |
| `tokens.email.ts`, `tokens.engine.json` | Generated values for React Email and the engine SDKs                                                                        |
| `typography.css`                        | Generated type classes, `.t-display-xl` to `.t-mono-sm` (design 4.2)                                                        |
| `motion.css`                            | The CSS half of the motion catalogue (design 6.2), `.sp-*` classes                                                          |
| `base.css`                              | Page colour and text colour from the theme                                                                                  |
| `fonts/`                                | Static TTFs and OFL licences, for OG images and the SDKs                                                                    |
| `src/format.ts` (`@sp/ui/format`)       | Money from integer cents, dates in the reader's locale and zone                                                             |
| `src/theme.ts` (`@sp/ui/theme`)         | The Dark, Light and System setting                                                                                          |
| `src/motion` (`@sp/ui/motion`)          | `reducedMotion()`, the motion setting, Web Animations helpers, `useCountUp` and `CountUp`, the `Animated` context           |

Rules the CI enforces: every contrast pair of design 2.4 and 3.5 (`contrast.test.ts`); no raw colour
outside `tokens*`, transitions and animations only on transform, opacity and colours, and keyframe
travel and scale only through the motion tokens (stylelint, `stylelint-plugin.mjs`); the money
pitch and banned phrases in every UI, email and chat string (`copy.test.ts`).

Components never use inline `style` attributes: the CSP forbids them. Set a computed transform
through the CSSOM (`element.style.setProperty`) after render instead.
