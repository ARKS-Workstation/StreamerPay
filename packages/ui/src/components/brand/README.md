# Platform marks

`glyphs.tsx` holds the Twitch Glitch and the Google "G" for the sign-in buttons (design 5.5, 7.2),
and `sign-in.module.css` the two brands' own button colours, the only place outside the token files
where raw colours are allowed (`stylelint.config.mjs`).

- **Source.** The path data is copied unchanged from the `logos` collection by Gil Barbara
  (github.com/gilbarbara/logos, CC0), as packaged in `@iconify-json/logos` 1.2.21: `twitch`,
  `google-icon`, for the game cards' platform marks `microsoft-windows-icon` and `apple`, and for
  the content rows `youtube-icon`. The brands' own download pages (brand.twitch.com, Google's
  sign-in branding kit) could not be reached from the build environment.
- **Colour.** The Glitch is drawn in white, as Twitch shows it on its purple `#9146FF`. The Google
  "G" keeps its four colours. The Windows and Apple marks are drawn in one colour (`currentColor`,
  `--sp-text-2` on the cards), to sit quietly beside the price; whether the brands accept that is
  checked before launch (below). The same goes for the Glitch and YouTube's icon beside a stream or
  a video, whose triangle is cut out so that the surface shows through.
- **Before launch** (M1a.43, live sign-in): compare the Twitch and Google marks and the Google
  button's colours, font and spacing with the current official kits, and replace anything that
  differs. Do the same for YouTube's icon (its colours and its smallest size), and for the Windows
  and Apple marks against Microsoft's and Apple's own guidelines: design 5.5 asks for each company's
  official asset, unmodified, and Apple's trademark guidelines may require written permission to
  show its logo. Until the owners settle that (PROGRESS.md, deviations), the game cards show the
  Apple mark only for a game set to `mac`, and none is yet; a text label ("macOS") is the fallback.
