# Font files for OG images and the SDKs

Static TrueType copies of the two families (design 4.1, 12.2), for places that cannot use the web's
`next/font` files: OG images rendered with `next/og` (Satori reads TTF, OTF and WOFF, not WOFF2)
and the engine SDKs, which may bundle them in games.

| File                                                   | Family           | Weight             |
| ------------------------------------------------------ | ---------------- | ------------------ |
| `FamiljenGrotesk-400.ttf` to `FamiljenGrotesk-700.ttf` | Familjen Grotesk | 400, 500, 600, 700 |
| `JetBrainsMono-400.ttf` to `JetBrainsMono-600.ttf`     | JetBrains Mono   | 400, 500, 600      |

They are the static instances Google Fonts serves (Familjen Grotesk v11, JetBrains Mono v24).

The stream overlay (design 8.3) has the two WOFF2 files inside its document: the Latin subset that
Google Fonts serves for each family, the same files that `next/font` gives the web app. They are
variable fonts, so one file has every weight.

| File                          | Family           | Weights    |
| ----------------------------- | ---------------- | ---------- |
| `FamiljenGrotesk-latin.woff2` | Familjen Grotesk | 400 to 700 |
| `JetBrainsMono-latin.woff2`   | JetBrains Mono   | 100 to 800 |

Both families are under the SIL Open Font License 1.1: `OFL-FamiljenGrotesk.txt` and
`OFL-JetBrainsMono.txt` must ship with any copy of the files, in a game included.
