# Platform marks

`glyphs.tsx` holds the Twitch Glitch and the Google "G" for the sign-in buttons (design 5.5, 7.2),
and `sign-in.module.css` the two brands' own button colours, the only place outside the token files
where raw colours are allowed (`stylelint.config.mjs`).

- **Source.** The path data is copied unchanged from the `logos` collection by Gil Barbara
  (github.com/gilbarbara/logos, CC0), as packaged in `@iconify-json/logos` 1.2.21: `twitch`,
  `google-icon`, and for the game cards' platform marks `microsoft-windows-icon` and `apple`. The brands' own download pages (brand.twitch.com, Google's sign-in branding kit)
  could not be reached from the build environment.
- **Colour.** The Glitch is drawn in white, as Twitch shows it on its purple `#9146FF`. The Google
  "G" keeps its four colours. The Windows and Apple marks are drawn in one colour (`currentColor`,
  `--sp-text-2` on the cards), as both brands allow for a compatibility mark.
- **Before launch** (M1a.43, live sign-in): compare both marks and the Google button's colours,
  font and spacing with the current official kits, and replace anything that differs.
