# StreamerPay design system

Draft v1, 8 Dec 2026. Every page, email, overlay and in-game element of StreamerPay follows this brief.

**Owner direction, 8 Dec 2026:** "use minimal swedish design for everything with microanimation and make the site look and feel professional but for gamers made by gamers."

**How to read it**
- **MUST** and **NEVER** are rules. Values marked **(default)** are tunable by a developer without sign-off. Items that change something in the build plan are collected in Appendix B.
- "Plan 9.7" means section 9.7 of `docs/build-plan.md`. T-, P- and O-numbers are the plan's terms, proposals and open items.
- The token file (Appendix A) is the source of truth. If prose and tokens disagree, the tokens win and the prose gets fixed.
- Every contrast ratio below was computed from the hex values in this file with the WCAG 2.x relative-luminance formula. Semi-transparent layers (panels, washes, tints) were composited in sRGB and rounded to 8-bit channels before measuring, as a browser renders them.
- Game names are not final (O1) and the domain is not final (O12). Examples use the slugs `horror`, `cozy`, `szr`, the placeholder domain `streamerpay.example` and a streamer called Maya with code `MAYA`.

**Surfaces covered**

| Surface | Plan section | Milestone |
|---|---|---|
| Storefront, game pages, notify-me | 6.1, 9.5, 14.1 | M1a (notify-me), M2 |
| Checkout, thank-you page, library, devices, refunds, buyer account | 6.1-6.6, 14.1 | M2 |
| `/activate` (device approval) | 8.2 | M3a |
| `/join`, sign-up, YouTube channel check and terms screen | 9.1, 12.1 | M1a |
| Creator dashboard: code, links, money states, payout bar, recap, invite card, content, tools, perks | 5.6, 9.3-9.11, 10.4, 12 | M1a-M4 |
| Personal page `/c/<handle>` and the kit | 9.9 | M1a-M4 |
| OBS overlay: sale alert and counter | 9.7 | M4 |
| Chat command replies | 9.8 | M1b |
| In-game badge and SDK screens (activation, update prompt) | 8.6, 9.6 | M3a (API and SDK), M4 (dashboard settings) |
| Help, support, legal, disclosure, unsubscribe and error pages | 3.7, 9.9, 14.1 | M1a onward |
| Ops console, including variant review and the funnel metrics | 11.6, 11.8, 14.2 | M0 (server side), M1a onward (pages) |
| Transactional and lead emails | 3.7, 7.4, 9.5, 9.10, 11.2 | M1a onward |

---

## 1. Principles

StreamerPay is a store made by gamers for gamers, run with Scandinavian restraint. It should feel like good hardware: quiet until you touch it, then precise.

1. **Function first.** Every element earns its place by helping someone buy, play, share or get paid. If removing it loses nothing, remove it.
2. **Lagom.** One accent colour, one sans, one mono, one icon set, a short type scale. No decoration added to fill space.
3. **Whitespace and a clear grid.** Generous spacing on a 4/8 grid. Content aligns to columns; nothing floats freely.
4. **Honest materials.** Real key art, real screenshots, real numbers from the ledger, real states. No stock photos, no fake testimonials, no countdown timers, no "only 3 left" on digital goods, no pre-ticked boxes. Money is never rounded up.
5. **Dark by default, light by choice.** Gamers and streamers live in dark UIs. Light is a full theme, not an afterthought.
6. **Calm UI, alive moments.** Motion confirms an action or marks progress; it never decorates. Playfulness is saved for earned moments: getting your code, first sale cleared, payout sent, invite unlocked.
7. **Built for the stream.** Anything a streamer might show on screen is safe to show (streamer-safe mode, an overlay with no money in it) and legible in a 720p stream.
8. **Made by gamers, not dressed as gamers.** The gamer feel comes from behaviour: keyboard shortcuts with keycaps, controller support in game, achievement-style milestones, copy that sounds like a person. **NEVER** use gamer clichés: RGB gradients, neon glows, glitch or stencil fonts, angled clip-path panels, fake HUD frames, carbon-fibre textures.
9. **Professional, never corporate.** Plain words, exact numbers, clear states. Trust comes from clarity, not from a suit.

---

## 2. Colour

Tokens are named after Nordic things where it helps people remember them. The names are internal and never appear in the UI.

### 2.1 Neutrals

| Token | Name | Dark (default) | Light | Use |
|---|---|---|---|---|
| `--sp-bg` | Natt (night) / Kalk (chalk) | `#0E1013` | `#F6F5F2` | Page background |
| `--sp-surface-1` | Granit / Papper | `#15181C` | `#FFFFFF` | Cards, panels, table bodies |
| `--sp-surface-2` | Skiffer (slate) / Lin (linen) | `#1C2025` | `#EFEDE8` | Inputs, raised areas, card hover, skeletons |
| `--sp-surface-3` | Berg (rock) / Sand | `#252A30` | `#E5E3DD` | Pressed states, hover on surface-2, progress tracks |
| `--sp-border` | Is (ice) / Grus (gravel) | `#2B3138` | `#DAD7D0` | Card and divider lines (decorative) |
| `--sp-border-strong` | Gråsten (greystone) | `#6E7782` | `#787C82` | Input borders, outlines that identify a control (≥3:1) |
| `--sp-text` | Snö (snow) / Bläck (ink) | `#EEF0F2` | `#15181C` | Primary text |
| `--sp-text-2` | Dimma (fog) / Grafit | `#A9B0B9` | `#454B53` | Secondary text, labels, inactive nav |
| `--sp-text-3` | Sten (stone) | `#8B939D` | `#5A6068` | Meta text, placeholders, struck-through list price |
| `--sp-text-disabled` | | `#5B626B` | `#9A9EA4` | Disabled controls only (exempt from contrast rules) |

No pure black or pure white text on a pure black or pure white background. Elevation comes from a surface step plus a border, not from shadows (5.4).

### 2.2 Accent: Midnattssol (midnight sun)

One accent, `#FFD23F`, in both themes. It is a warm signal yellow: legible on dark at 13.19:1, distinct from Twitch purple and YouTube red, and the strongest possible "press here" on a stream.

| Token | Dark | Light | Use |
|---|---|---|---|
| `--sp-accent` | `#FFD23F` | `#FFD23F` | Primary button fill, brand pixel, selection, current-nav bar, alert rule on the overlay |
| `--sp-accent-hover` | `#FFDE70` | `#FFDE70` | Primary hover |
| `--sp-accent-press` | `#F2C21F` | `#F2C21F` | Primary pressed |
| `--sp-on-accent` | `#0E1013` | `#15181C` | Text and icons on the accent |
| `--sp-accent-edge` | `#FFD23F` | `#6E5300` | 1px border of the primary button; in light theme it gives the yellow button a visible edge |
| `--sp-link` | `#FFD23F` | `#6E5300` | Inline links (always underlined) |
| `--sp-focus` | `#FFD23F` | `#15181C` | Focus ring |

Rules:
- **At most one primary (accent) button per view.** Everything else is secondary or ghost.
- The accent covers no more than about 5% of any screen. **NEVER** use it as a large background, for money states, for errors, or as text on a light background (use `--sp-link`, dark ochre `#6E5300`).
- The **brand pixel** is a yellow square the height of the wordmark's cap height. It appears in the wordmark, the favicon, the milestone card and the in-game badge, and nowhere else. The favicon is the pixel alone: a `#FFD23F` square filling the middle 50% of a `#0E1013` square with a 20% corner radius, shipped as SVG, a 32px PNG and a 180px `apple-touch-icon`. The wordmark is "StreamerPay" in Familjen Grotesk 700, tracking -0.01em, with the pixel before it. It is provisional until a logo is commissioned; a logo is out of scope for this brief.

### 2.3 Semantic colours and money states

| Token | Name | Dark | Light | Meaning |
|---|---|---|---|---|
| `--sp-info` | Fjord | `#6FA8FF` | `#1C56B0` | Information, waiting on time |
| `--sp-success` | Gran (spruce) | `#4CC38A` | `#146640` | Done, yours, working |
| `--sp-warning` | Rönnbär (rowanberry) | `#FF9A57` | `#934205` | Needs attention, on hold |
| `--sp-danger` | Lingon (lingonberry) | `#FF6E6E` | `#B02828` | Error, reversed, destructive |
| `--sp-danger-fill` / `--sp-on-danger` | | `#FF6E6E` / `#0E1013` | `#B02828` / `#FFFFFF` | Danger button |
| `--sp-live` | | `#FF6E6E` | `#B02828` | The static "LIVE" dot (the one place red means something other than an error) |

**Money states (plan 5.6).** Colour tells you the family; the icon and the word tell you the state. A chip never relies on colour alone.

| State | Token | Dark | Light | Icon (Lucide) | Chip label | Family |
|---|---|---|---|---|---|---|
| Pending | `--sp-money-pending` | `#6FA8FF` | `#1C56B0` | `Clock` | Pending | Waiting on the refund window |
| Reserved | `--sp-money-reserved` | `#A9B0B9` | `#454B53` | `Lock` | Reserved | Waiting on the first-payout rule (outline chip: no fill, 1px border in the state colour) |
| Held | `--sp-money-held` | `#FF9A57` | `#934205` | `CirclePause` | Held | Waiting on a check |
| Cleared | `--sp-money-cleared` | `#4CC38A` | `#146640` | `CircleCheck` | Cleared | Yours |
| In payout | `--sp-money-in-payout` | `#4CC38A` | `#146640` | `Send` | In payout | Yours, moving |
| Paid | `--sp-money-paid` / `--sp-on-money-paid` | `#EEF0F2` / `#0E1013` | `#15181C` / `#FFFFFF` | `Check` | Paid | Done: the only solid chip, so finished money reads as final |
| Reversed | `--sp-money-reversed` | `#FF6E6E` | `#B02828` | `Undo2` | Reversed | Cancelled by a refund or dispute |
| Negative balance | `--sp-danger` (figure only, no chip) | `#FF6E6E` | `#B02828` | `CircleAlert` | (sentence, see 9.4) | Netted against future earnings |

Chip fill is the state colour mixed 14% into surface-1, as an opaque colour (`color-mix(in srgb, <state> 14%, var(--sp-surface-1))`), so the chip's text contrast is the same on every surface it sits on; the label and icon use the full state colour. Paid is a solid chip; Reserved is an outline chip. (A transparent 14% tint would fail 4.5:1 on surface-3: 4.29:1 dark, 4.17:1 light for Reversed.)

### 2.4 Contrast checks (WCAG AA)

Text needs ≥4.5:1 (AA, normal text). Control boundaries, focus rings and meaningful graphics need ≥3:1. Every text token passes on every surface in its theme:

| Theme | Foreground | on bg | on surface-1 | on surface-2 | on surface-3 | Lowest |
|---|---|---|---|---|---|---|
| Dark | text `#EEF0F2` | 16.68 | 15.59 | 14.33 | 12.65 | 12.65 |
| Dark | text-2 `#A9B0B9` | 8.71 | 8.14 | 7.48 | 6.61 | 6.61 |
| Dark | text-3 `#8B939D` | 6.13 | 5.73 | 5.27 | 4.65 | 4.65 |
| Dark | link `#FFD23F` | 13.19 | 12.33 | 11.34 | 10.01 | 10.01 |
| Dark | info / pending `#6FA8FF` | 7.91 | 7.39 | 6.80 | 6.00 | 6.00 |
| Dark | success / cleared `#4CC38A` | 8.60 | 8.04 | 7.39 | 6.53 | 6.53 |
| Dark | warning / held `#FF9A57` | 9.08 | 8.49 | 7.81 | 6.89 | 6.89 |
| Dark | danger / reversed `#FF6E6E` | 6.99 | 6.54 | 6.01 | 5.31 | 5.31 |
| Light | text `#15181C` | 16.33 | 17.81 | 15.22 | 13.88 | 13.88 |
| Light | text-2 `#454B53` | 8.08 | 8.81 | 7.53 | 6.86 | 6.86 |
| Light | text-3 `#5A6068` | 5.82 | 6.35 | 5.43 | 4.95 | 4.95 |
| Light | link `#6E5300` | 6.64 | 7.24 | 6.19 | 5.64 | 5.64 |
| Light | info / pending `#1C56B0` | 6.40 | 6.98 | 5.97 | 5.44 | 5.44 |
| Light | success / cleared `#146640` | 6.41 | 6.99 | 5.97 | 5.45 | 5.45 |
| Light | warning / held `#934205` | 6.37 | 6.95 | 5.94 | 5.41 | 5.41 |
| Light | danger / reversed `#B02828` | 6.06 | 6.60 | 5.64 | 5.15 | 5.15 |

Other pairs checked:

| Pair | Dark | Light |
|---|---|---|
| On-accent text on accent / on hover / on pressed | 13.19 / 14.46 / 11.35 | 12.33 / 13.51 / 10.61 |
| Danger button text on danger fill | 6.99 | 6.60 |
| Paid chip text on paid fill | 16.68 | 17.81 |
| State chip text on its opaque fill (lowest of pending, cleared, held, reversed; the fill is the same on every surface) | 5.36 (reversed) | 5.25 (reversed) |
| Reserved outline chip: text and border on bg / surface-1 / surface-2 / surface-3 | 8.71 / 8.14 / 7.48 / 6.61 | 8.08 / 8.81 / 7.53 / 6.86 |
| Border-strong against every surface (control boundary, ≥3:1) | 3.18 lowest | 3.27 lowest |
| Focus ring against bg / surface-1 | 13.19 / 12.33 | 16.33 / 17.81 |
| Light primary button edge `#6E5300` against bg | n/a | 6.64 |
| Twitch sign-in button: white on `#9146FF` (Twitch's brand colour, not ours) | 4.64 | 4.64 |

Overlay and in-game badge panels sit over unknown gameplay, so they were checked against worst-case backgrounds (white, yellow, red, grey, black) behind a Natt panel:

| Panel opacity | Snö text, lowest | Dimma text, lowest | Accent text, lowest |
|---|---|---|---|
| 92% (overlay) | 13.79 (over white) | 7.20 (over white) | 10.91 (over white) |
| 80% (badge minimum) | 9.11 (over white) | 4.76 (over white) | 7.21 (over white) |
| 70% (not allowed) | 6.25 | 3.27 (fails) | 4.95 |

So the badge's opacity setting has a floor of 80%, and overlay and badge text uses only `--sp-text`, `--sp-text-2` and the accent, never `--sp-text-3`.

Decorative card borders (`--sp-border`, 1.45:1 dark, 1.32:1 light) are below 3:1 on purpose. They never identify a control on their own; inputs use `--sp-border-strong`.

Disabled text is below 4.5:1 on purpose (WCAG exempts inactive controls); every disabled control that is not self-explanatory says why (7.1).

### 2.5 Colour rules
- **NEVER** colour alone: every state has an icon and a word; links are underlined; errors have an icon and text.
- **NEVER** raw colour values (hex, `rgb()`, `hsl()`, named colours) in components. Use tokens. A lint rule enforces this (12.7).
- The only gradients: the game wash and the key-art legibility fade (3.3), the payout bar's pending stripes (7.2) and the skeleton sweep (6.2). No other gradients, glows or glass blur.
- `::selection` uses the accent with `--sp-on-accent` text.
- Images and video never carry the only copy of any text.

---

## 3. Per-game theming

### 3.1 Rule
The platform chrome (header, footer, buttons, forms, checkout, dashboard, console) stays neutral and identical on every page. Each game page takes **one** extra colour, `--sp-game`, derived from that game's key art. The key art carries the game's personality; the colour just ties the page to it.

### 3.2 Deriving a game accent
1. Take the most characteristic saturated hue from the final key art (not the darkest or the most common colour).
2. Clamp it to these limits, in OKLCH:

| Limit | Dark-theme value | Light-theme value |
|---|---|---|
| Lightness L | 0.75-0.88 | 0.42-0.52 |
| Chroma C | 0.06-0.16 | 0.06-0.14 |
| Contrast as text on bg, surface-1 and surface-2 | ≥4.5:1 | ≥4.5:1 |
| Hue distance from the platform accent (OKLCH hue 91°) | ≥30° | ≥30° |

3. Store both variants in the token file under `[data-game="<slug>"]` and add them to the contrast test (12.7).

### 3.3 Where the game accent may appear
- The **wash**: a radial gradient on the hero section, under the key art, exactly `background: radial-gradient(ellipse 80% 60% at 50% 0%, color-mix(in srgb, var(--sp-game) 12%, transparent), transparent 100%)`. Only `--sp-text` and `--sp-text-2` sit on the wash (checked at its 12% peak: Snö on the dark washes ≥13.16:1, Dimma ≥6.87:1; light-theme Bläck ≥13.64:1, Grafit ≥6.74:1).
- The **key-art legibility fade** (not a game colour, listed here because it sits with the wash): a layer over the bottom third of the hero key art, `linear-gradient(to bottom, transparent 0%, var(--sp-bg) 100%)`, so the title and price block always sit on `--sp-bg` or the wash, never on raw art.
- A 2px rule under the game title.
- Genre tags and the "Coming soon" chip on that game's page (text in `--sp-game`).
- The chapter/series progress line on that game's page, if one is shown.
- An 8px dot next to the game's name in dashboard tables and the console, to tell the three games apart at a glance (always next to the name, never alone).

### 3.4 Where it never appears
Buttons (the Buy button is always the platform yellow, so buying looks the same everywhere), links, focus rings, form states, money states, error and success messages, the overlay, emails, the in-game badge.

### 3.5 Working accents (placeholders until final key art)

| Game | Name | Dark `--sp-game` | OKLCH (L, C, H) | Text on bg / s1 / s2 | Light `--sp-game` | OKLCH | Text on bg / s1 / s2 |
|---|---|---|---|---|---|---|---|
| Horror | Irrbloss (will-o'-the-wisp): cold, ghostly | `#7FE0C4` | 0.839, 0.101, 173° | 12.12 / 11.33 / 10.42 | `#0C6B58` | 0.473, 0.086, 174° | 5.91 / 6.44 / 5.51 |
| Cozy | Hjortron (cloudberry): warm | `#FFAA70` | 0.809, 0.125, 54° | 10.19 / 9.53 / 8.76 | `#904400` | 0.476, 0.122, 52° | 6.39 / 6.97 / 5.96 |
| SZR racing | Blixt (lightning): fast, electric | `#5CC6FF` | 0.787, 0.127, 235° | 9.96 / 9.31 / 8.56 | `#075F92` | 0.466, 0.110, 243° | 6.29 / 6.86 / 5.86 |

### 3.6 What game teams deliver
- Hero key art: 3840×2160 master with the title and focal point inside the central 60%, so it survives the 21:9 desktop crop and the 4:5 mobile crop.
- Capsule (store card): 1200×1600 (3:4), title included.
- Logo: SVG or transparent PNG, for the hero and OG images.
- 6-10 screenshots at 1920×1080, and an optional trailer (never autoplays).
- Content descriptors for the horror page's content notice (plan 14.1).

---

## 4. Typography

### 4.1 Families
- **Familjen Grotesk** for display and UI. A Google Font (OFL) by Familjen STHLM, a Stockholm agency. Weights 400, 500, 600 and 700 with italics. Its digits are tabular by default (all ten digits share one advance width; checked in the served font), so numbers in body text and tables align without extra work. It also has `pnum` for proportional digits in long prose.
- **JetBrains Mono** for codes, money, counters, user codes, links shown as text, chat-bot lines and hashes. OFL, on Google Fonts, weights 100-800. All monospace digits are tabular by nature.

Why a mono for codes: in Familjen Grotesk `0`/`O` and `l`/`I` are nearly identical (rendered and checked). JetBrains Mono has a dotted zero, an `l` with a tail and a serifed `I`, so `MAYA_0`, `SP-7K2Q` and an 8-character activation code read without doubt. A dotted zero also avoids a slashed zero, which in a Nordic design looks like the letter Ø.

Fallback stacks:
- Sans: `Familjen Grotesk, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`
- Mono: `JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace`

### 4.2 Type scale
rem values assume a 16px root. Mobile sizes apply below 768px.

| Token | Font | Size / line height (desktop) | Mobile | Weight | Tracking | Use |
|---|---|---|---|---|---|---|
| `display-xl` | Sans | 64 / 68 | 40 / 44 | 700 | -0.02em | Game title on the hero |
| `display` | Sans | 48 / 52 | 34 / 38 | 700 | -0.02em | Storefront hero line |
| `h1` | Sans | 36 / 42 | 28 / 34 | 600 | -0.015em | Page titles |
| `h2` | Sans | 28 / 34 | 24 / 30 | 600 | -0.01em | Section titles |
| `h3` | Sans | 22 / 28 | 20 / 26 | 600 | -0.005em | Card titles, game card names |
| `h4` | Sans | 18 / 24 | 18 / 24 | 600 | 0 | Dialog titles, small headings, toast titles |
| `body-lg` | Sans | 18 / 28 | 17 / 26 | 400 | 0 | Pitches, help pages |
| `body` | Sans | 16 / 24 | 16 / 24 | 400 | 0 | Default text |
| `body-sm` | Sans | 14 / 20 | 14 / 20 | 400 | 0 | Table cells, meta, help text |
| `label` | Sans | 14 / 20 | 14 / 20 | 500 | 0.01em | Buttons, form labels, nav |
| `eyebrow` | Sans | 12 / 16 | 12 / 16 | 600 | 0.08em, uppercase | "UNLOCKED", "LIVE", section eyebrows. Never for sentences |
| `mono-display` | Mono | 56 / 60 | 40 / 44 | 500 | -0.02em | The headline balance on the dashboard |
| `mono-xl` | Mono | 32 / 40 | 28 / 36 | 500 | 0 | Code chip, price on the game page, user code on `/activate` |
| `mono-lg` | Mono | 20 / 28 | 20 / 28 | 500 | 0 | Figures in cards, counters |
| `mono` | Mono | 16 / 24 | 16 / 24 | 400 | 0 | Inline codes, money in tables, links as text |
| `mono-sm` | Mono | 14 / 20 | 14 / 20 | 400 | 0 | Console tables, hashes, keycaps |

### 4.3 Rules
- Weights: 400 body, 500 labels and money, 600 headings, 700 display only. No light weights (below 400) anywhere.
- Sentence case everywhere, including buttons. Creator codes are always uppercase, with +0.04em tracking.
- Activation user codes are shown in two groups of four: `WDJB-MJHT`.
- Money: always `$` plus two decimals with thousands separators (`$1,204.50`), formatted with `Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })` from integer cents at display time. Negative amounts use a true minus sign (`−$4.20`) in the UI and an ASCII hyphen in plain text and chat: format the absolute value, then prefix U+2212 (`Intl` itself outputs a hyphen). Delta chips use `signDisplay: 'exceptZero'` (`+$7.62`).
- Dates always show the month as a word, formatted with `Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' })` (the year is dropped when it is the current year). Never numeric-only dates like `03/04`. On the web, `locale` is the first `Accept-Language` entry read on the server (fallback `en-US`) and passed to the client, so server and client render the same string; examples in this brief show the `en-GB` form `12 Jan 2027` (`en-US` gives `Jan 12, 2027`). Emails use `en-US`.
- Time zone: the browser writes its IANA zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`) to a `tz` cookie on the first page a signed-in person opens (visitors get none); the server formats dates in that zone, and in UTC until the cookie exists. Emails use the zone last saved for the account, else UTC. The overlay's "today" counter uses the streamer's saved zone.
- Body text measure: at most 72 characters (680px at `body`).
- Line breaks: a heading's lines come out even, and no text ends on one lone word (`text-wrap: balance` and `pretty`).
- Minimum text size: 14px for anything a user must read; 12px only for uppercase eyebrows and keycaps.

---

## 5. Space, layout, shape and icons

### 5.1 Spacing (4/8 grid)

| Token | Value | Typical use |
|---|---|---|
| `--sp-space-4` | 4px | Icon-to-label gap in chips, hairline offsets |
| `--sp-space-8` | 8px | Gap between related controls, chip padding |
| `--sp-space-12` | 12px | Input padding, small card gaps |
| `--sp-space-16` | 16px | Default gap, mobile card padding, mobile page margin |
| `--sp-space-24` | 24px | Card padding, grid gutter |
| `--sp-space-32` | 32px | Between groups inside a section |
| `--sp-space-48` | 48px | Between sections (mobile), desktop page margin |
| `--sp-space-64` | 64px | Between sections (desktop) |
| `--sp-space-96` | 96px | Hero padding, major breaks |
| `--sp-space-128` | 128px | Storefront hero top padding on wide screens |

All component dimensions are multiples of 4. Vertical rhythm follows the line heights in 4.2, which are all multiples of 4.

### 5.2 Layout grid and breakpoints

| Breakpoint | Width | Columns | Gutter | Page margin |
|---|---|---|---|---|
| base | < 768px | 4 | 16px | 16px |
| `md` | ≥ 768px | 8 | 24px | 32px |
| `lg` | ≥ 1024px | 12 | 24px | 48px |
| `xl` | ≥ 1280px | 12 | 24px | auto (content max 1200px, centred) |

- Storefront, game pages, `/c` and help pages: max content width 1200px; long text at most 680px wide.
- Dashboard: a 240px sidebar from `lg` up, content on the 12-column grid beside it. Below `lg`: a top bar and a bottom tab bar (Home, Money, Content, Tools; Invite, Settings, Help and Sign out live in the top-bar menu). In the sidebar Help and Sign out stand at the foot, apart from the sections.
- Ops console: a 220px sidebar, fluid content with no max width (tables need the room).
- Control heights: 32px (compact, console), 40px (default), 48px (primary actions on game pages and checkout). On touch devices (`pointer: coarse`) every target is at least 44×44px.

### 5.3 Radii

| Token | Value | Use |
|---|---|---|
| `--sp-radius-sm` | 4px | Keycaps, skeleton lines, tags |
| `--sp-radius-md` | 8px | Buttons, inputs, menus, toasts, code chip, in-game badge |
| `--sp-radius-lg` | 12px | Cards, dialogs, key art, capsules |
| `--sp-radius-pill` | 999px | State chips, avatars, the payout bar |

### 5.4 Borders over shadows
- Every card, input, table and panel is a surface plus a 1px border. Hierarchy comes from surface steps (bg, then surface-1, then surface-2), not shadows.
- 2px lines only for focus rings, current-item indicators and the game-title rule.
- One shadow token, `--sp-shadow-float`, for layers that float over content: menus, popovers, toasts, dialogs. Dark: `0 8px 24px rgb(0 0 0 / 0.40)`. Light: `0 8px 24px rgb(21 24 28 / 0.12)`.
- Dialog scrim: `rgb(0 0 0 / 0.64)` dark, `rgb(21 24 28 / 0.40)` light. No backdrop blur.

### 5.5 Icons: Lucide
- One outline set: **Lucide** (`lucide-react`, ISC licence), imported per icon so unused icons are tree-shaken.
- Sizes 16, 20 and 24px. Stroke 1.5 at 20 and 24px, 2 at 16px (thin strokes break up at small sizes). Icons take `currentColor`.
- Icons sit on the 4px grid, vertically centred on the label's line box, 8px from the label.
- An icon-only button always has an `aria-label` and a tooltip.
- Core mapping: copy `Copy`, copied `Check`, link `Link`, external `ExternalLink`, download `Download`, game `Gamepad2`, stream `Radio`, video `MonitorPlay`, chat `MessageSquare`, overlay `Tv`, money `Banknote`, invite `UserPlus`, streamer-safe `EyeOff` / `Eye`, shortcuts `Keyboard`, help `CircleQuestionMark`, info `Info`, warning `TriangleAlert`, error `CircleAlert`, what opens in place `ChevronRight` and once open `ChevronDown` (never the browser's own triangle), settings `Settings`, search `Search`, regenerate `RefreshCw`, unlock `LockOpen`, plus the money-state icons in 2.3. Lucide renames icons now and then; pin the package version and check names on lucide.dev when upgrading.
- Brand logos (Twitch, Google, YouTube, Windows, Apple) are not Lucide icons. Use each company's official asset, unmodified, at the size its guidelines require.

### 5.6 Imagery
- The only imagery is game key art, screenshots, trailers, streamer avatars and video thumbnails. No stock photography, no illustrations of coins or rockets, no 3D renders in the chrome.
- Key art is served with `next/image` (AVIF/WebP, explicit `sizes`), with a 12px radius and no border.
- Trailers never autoplay. The horror trailer shows the content notice before it plays.
- Avatars are circles with a 1px `--sp-border` ring, at 32, 48 or 96px.

---

## 6. Motion

Motion confirms, guides and rewards. It never decorates and never delays. Most of it is CSS; nothing in the product depends on an animation finishing.

### 6.1 Tokens

| Token | Value | Use |
|---|---|---|
| `--sp-dur-xs` | 80ms | Press down |
| `--sp-dur-s` | 160ms | Hover, colour changes, press release, fades out |
| `--sp-dur-m` | 240ms | Toasts, menus, tabs, dialog enter, overlay alert exit |
| `--sp-dur-l` | 400ms | Milestone enter, overlay alert enter |
| `--sp-dur-xl` | 800ms | Number count-up, payout bar fill |
| `--sp-dur-shimmer` | 1400ms | Skeleton sweep (one cycle) |
| `--sp-hold-copied` | 1500ms | "Copied" state before reverting |
| `--sp-hold-toast` | 5000ms | Toast on screen (errors stay until dismissed) |
| `--sp-hold-milestone` | 6000ms | Milestone card on screen |
| `--sp-hold-alert` | 6000ms (default) | Overlay sale alert on screen |
| `--sp-ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` | State changes (hover, press, tabs) |
| `--sp-ease-out` | `cubic-bezier(0.16, 1, 0.3, 1)` | Entrances, fills, count-up |
| `--sp-ease-in` | `cubic-bezier(0.7, 0, 0.84, 0)` | Exits |
| `--sp-ease-snap` | `cubic-bezier(0.34, 1.56, 0.64, 1)` | Small overshoot: copy check, milestone, overlay alert. Nowhere else |
| `--sp-move-2` | 2px | Hover lift |
| `--sp-move-4` | 4px | Menu, popover and tooltip travel; wrong-code shake distance |
| `--sp-move-8` | 8px | Toast travel, mobile sheet travel |
| `--sp-move-12` | 12px | Milestone card enter, overlay alert exit |
| `--sp-move-24` | 24px | Overlay alert enter |
| `--sp-press-scale` | 0.97 | Button press |
| `--sp-enter-scale` | 0.98 | Dialog and sheet enter |
| `--sp-milestone-scale` | 0.96 | Milestone card enter |
| `--sp-check-scale` | 0.6 | Copy check mark enter |

Under reduced motion (6.4) every `--sp-move-*` token becomes `0px` and every `*-scale` token becomes `1`. Fades stay. Every travel and scale in 6.2 MUST use these tokens (a transform written with a raw px or scale value fails review), so that one switch handles the CSS half of the catalogue; the JS half reads the same flag (6.4).

### 6.2 Catalogue

| Micro-animation | Trigger | What moves | Timing | Reduced motion |
|---|---|---|---|---|
| Button press | `:active` | Scale to 0.97; fill to the pressed colour | Down `xs` standard, up `s` standard | Colour change only |
| Hover lift | Pointer over an interactive card (game card, content row, tool card) | `translateY(calc(-1 * var(--sp-move-2)))`; border to `--sp-border-strong` | `s` standard | Border change only |
| Focus ring | `:focus-visible` | Nothing: the ring appears at full strength at once | Instant | Same |
| Copy to clipboard | Click Copy, or press `c` or `1`-`3` | Icon cross-fades `Copy` to `Check` (120ms); the check scales from `--sp-check-scale` to 1 with snap (`m`); the label changes "Copy" to "Copied"; the chip border turns accent. Reverts after `--sp-hold-copied` with an `s` fade | See left | Instant swap of icon and label, no scale |
| Earnings count-up | A money figure whose value rose since its creator last saw it, on any device. The last-seen values are kept with the account on our servers, never in the browser (Cookie Notice 4.1, 4.2), and written after the figure renders; with no stored value there is no count-up | Digits count from the last-seen value to the new one; a "+$7.62" delta chip fades in beside it | `xl` ease-out, starts after 200ms | Final value at once; the delta chip appears without a fade |
| Toast | A background action finishes (link made, settings saved, test alert sent) | Fades in and travels `--sp-move-8` up from the bottom-right (top-centre on mobile); exits with a fade | In `m` ease-out; out `s` ease-in; on screen `--sp-hold-toast`; hover or focus pauses the timer | Fade only |
| Milestone unlock | Funnel events: link live, first sale, first sale cleared, first payout paid, invite unlocked, proven seller (plan 11.7, 9.11). The code reveal at sign-up is the first unlock; it goes in the Unlocks list without a card | Card enters from the top right (travels `--sp-move-12`, scales `--sp-milestone-scale` to 1, snap); one diagonal shine across the icon tile; eight 4px yellow pixels burst from the tile and fade | Enter `l`; shine 600ms after 200ms; pixel burst 600ms ease-out; on screen `--sp-hold-milestone` | Fade in `s`; no shine, no pixels, no travel |
| Payout bar fill | Dashboard load when the bar's value changed since the last visit (last-seen values kept as for the count-up) | The cleared and pending segments grow from the last-seen widths to the current ones (`transform: scaleX`, origin left). On reaching the threshold, the end cap pulses once (opacity 1, 0.4, 1) | `xl` ease-out, starts after 200ms; pulse `l` | Final widths at once, no pulse |
| Overlay sale alert, entrance | A sale event passes the checks (plan 9.7) | Panel fades in and travels `--sp-move-24` up (snap); the 4px accent rule on its left grows from 0 to full height (`scaleY`) | Panel `l`; rule `m` after 120ms | Fade only (`m`). This column is what the "Calm alerts" setting does (8.3) |
| Overlay sale alert, exit | After `--sp-hold-alert` | Fades out, travels `--sp-move-12` down | `m` ease-in; the next queued alert starts 600ms later | Fade only |
| Overlay counter tick | Counter value rises | The changed digits roll one line height: old digit moves up and out, new digit moves in from below (WAAPI in the overlay script) | `m` ease-out | Instant swap (when Calm alerts is on) |
| Skeleton loading | A region still loading after 300ms | A soft highlight sweeps left to right across surface-2 blocks; content replaces it with an `s` fade | `--sp-dur-shimmer`, linear, repeating | Static blocks, no sweep |
| Three-pixel loader | Busy button or inline wait | Three 4px squares light up in turn | 900ms per cycle | Three static squares at 60% opacity, plus "Loading" for screen readers |
| Tabs | Tab change | The 2px current-tab underline slides to the new tab | `m` standard | Jumps |
| New theme | A theme is chosen in Settings | The page cross-fades to the new colours | `m` standard | At once |
| Dialog and sheet | Open and close | Scrim fades; the panel fades and scales `--sp-enter-scale` to 1 (sheets travel up `--sp-move-8` on mobile) | In `m` ease-out, out `s` ease-in | Fade only |
| Menu, popover, tooltip | Open | Fade plus `--sp-move-4` travel; tooltips show after a 400ms hover delay (instantly on focus) | `s` ease-out | Fade only |
| Wrong code shake | Invalid code on `/activate` or the 6-digit sign-in code | The input shakes sideways `--sp-move-4`, three times | `m` total | No shake; red border and message only |
| Keys of a link | `g` is pressed, or a sidebar link is pointed at or focused (8.2) | The link's two keycaps fade in at its right end, and out again | `s` standard | Same |
| Hold to reveal | Turning streamer-safe mode off while live (8.1) | A bar fills under the toggle while S or the button is held; release early and it drains | 1000ms linear fill; `s` drain | Same: this is progress feedback, not decoration |
| Code reveal | The sign-up screen shows the new code (plan 9.1) | Code characters fade in left to right, 30ms apart, then the chip border turns accent for 600ms | About 400ms in total | Shown at once |
| In-game badge sale flash | Badge sale event, only if switched on (off by default, plan 9.6) | Badge border turns accent and back, once | 600ms | The SDK skips it when the game's own reduce-motion or reduce-flashing option is on |

### 6.3 What never animates
- Page loads and route changes: no page transitions, no fade-in-on-scroll, no parallax, no animated backgrounds.
- Prices, totals, tax and anything on the checkout path. Prices never count up.
- Money going down: reversals, negative balances and corrections appear instantly. The count-up only ever counts up.
- Legal text, terms, receipts and error messages (except the wrong-code shake).
- The appearance of the focus ring.
- Layout: nothing animates width, height, margin, padding, top or left. Anything that travels, grows, shrinks or fades uses only `transform` and `opacity`, so nothing shifts the layout. Colour changes on hover, press and state (background, border and text colour) may transition over `--sp-dur-s`; the focus ring's `box-shadow` never transitions.
- Key art: no zoom on hover, no Ken Burns, no autoplaying video.
- Emails: no animation at all, including no animated GIFs.
- The ops console beyond press, hover, focus, toasts, skeletons and the loader. Its dialogs, menus, popovers, tooltips and tabs appear and disappear without animation: those `packages/ui` components read an `animated` flag from a React context, which the console layout sets to false. The console is a tool; speed wins.
- Anything that flashes more than three times in any one second, anywhere.
- No infinite animations in the dashboard or console other than skeletons and the loader. The LIVE dot is static.

### 6.4 Reduced motion
- Web: the `prefers-reduced-motion: reduce` media query, plus a per-account setting (System, Reduce, Full; default System) stored in a cookie and applied on the server as `data-motion="system"`, `"reduce"` or `"full"` on `<html>`, so it works on a shared streaming PC whose OS setting the streamer doesn't control. Signed-out visitors get `system`.
- Under Reduce: all travel and scale tokens go to their rest values (Appendix A), fades stay at their normal duration, and every JS-driven animation (count-up, payout bar, shimmer, pixel burst, shine, shake, hold-to-reveal drain) calls one helper, `reducedMotion()` in `packages/ui`, and renders the end state. The helper returns true when `data-motion` is `reduce`, or when it is `system` and `matchMedia('(prefers-reduced-motion: reduce)')` matches; it re-evaluates on the media query's `change` event. The per-item behaviour is in the last column of 6.2.
- Overlay: viewers can't set preferences for a stream, so the overlay ignores `prefers-reduced-motion` and uses its own "Calm alerts" setting in the dashboard (8.3); when it is on, the overlay rows of 6.2 follow their last column.
- In game: the SDK reads the game's own accessibility settings (8.4).

---

## 7. Components

### 7.1 Global state rules
Every component follows these unless its row in 7.2 says otherwise.

| State | Treatment |
|---|---|
| Default | As specified per component |
| Hover (only on devices with `pointer: fine`) | Surface steps up one level (surface-1 to surface-2, surface-2 to surface-3); border to `--sp-border-strong`; primary to `--sp-accent-hover`; link underline thickens from 1px to 2px; interactive cards lift 2px. Hover is never the only way to learn something |
| Focus (`:focus-visible`) | `box-shadow: 0 0 0 2px var(--sp-bg), 0 0 0 4px var(--sp-focus)`, plus `outline: 2px solid transparent` so Windows forced-colours mode still draws a ring. Never removed, never animated in |
| Active / pressed | Primary to `--sp-accent-press`; others to surface-3; buttons scale to 0.97 |
| Selected / current | 2px accent indicator (left bar in navs, underline in tabs); text moves from text-2 to text; `aria-current` or `aria-selected` set |
| Disabled | `--sp-text-disabled` text, `--sp-border` border, no hover, `cursor: not-allowed`. Prefer `aria-disabled` with a tooltip or help line saying why ("Add bank details first") over a silent `disabled` |
| Loading | Buttons keep their width; the label is replaced by the three-pixel loader; `aria-busy="true"`. Regions show skeletons after 300ms (none before, to avoid flicker) |
| Error | Border `--sp-danger`; a message below with a 16px `CircleAlert` and text in `--sp-danger`, linked by `aria-describedby` (what went wrong after a press says so under its button in the same way); the user's input is kept; focus moves to the first invalid field on submit |
| Empty | A 24px icon in text-3, a one-line title (`h4`), one sentence, one action. Voice in 9.3 |

### 7.2 Inventory

**Foundations**

| Component | Anatomy and sizes | Variants | Specific states |
|---|---|---|---|
| Button | Height 32, 40 or 48; padding 0 16 (0 24 at 48); radius 8; `label` type; icon 16 or 20 at 8px from the label | Primary (accent fill, on-accent text, 1px accent-edge), secondary (surface-2, border-strong, text), ghost (transparent, text-2, turns text on hover), danger (danger fill, on-danger text) | Loading: loader replaces label. A destructive button sits inside a confirm dialog that names the action, never directly on a page |
| Icon button | 40×40 (32×32 compact), radius 8 | Ghost or secondary | Tooltip with the label on hover and focus |
| Platform sign-in | Height 48, full width on mobile | "Sign in with Twitch": Twitch purple `#9146FF`, white text, official glyph. "Sign in with Google": the official Google button as Google's branding rules require; the words "For YouTube creators" sit above it as a label, not inside it | Our focus ring; everything else per each brand's rules. Loading after click (OAuth redirect) |
| Text input, email, select, textarea | Height 40; surface-2; 1px border-strong; radius 8; padding 0 12; label above (`label`), help below (`body-sm`, text-2) | Default, with prefix icon, with suffix action | Placeholder in text-3, never used as the label. Error replaces the help text. Read-only uses surface-1 and no border-strong |
| 6-digit sign-in code | One field (not six boxes), `mono-xl`, tracking 0.3em, `inputmode="numeric"`, `autocomplete="one-time-code"` | | Paste works; submits itself at 6 digits; wrong code shakes (6.2) and says how many tries are left |
| Checkbox, radio, switch | Box 20px, radius 4 (radio round); switch 36×20 | | On: accent fill with on-accent check or knob. Label text is clickable |
| Tabs and segmented control | Tabs: `label` type, 2px underline when current. Segmented: surface-2 track, surface-3 selected | | Arrow keys move between tabs |
| Tooltip | Inverted (text-coloured fill, bg-coloured text), `body-sm`, radius 4, max 280px wide | | Shows after 400ms on hover, at once on focus; dismissed by Esc; never holds the only copy of essential information |
| Dialog and sheet | Max 560px wide, surface-1, border, radius 12, float shadow; title `h4`; bottom sheet on mobile | Default, confirm, destructive confirm | A destructive confirm restates exactly what happens ("Mark batch 2027-02 paid: 214 transfers, $18,240.11"); the confirm button repeats the verb; focus starts on Cancel |
| Toast | Surface-2, border, float shadow, radius 8, max 400px wide; icon + text + one optional action | Info, success, warning, danger (only the icon takes the colour) | Errors don't auto-dismiss. At most 3 stacked. Announced through `role="status"` (errors through `role="alert"`) |
| Banner (site status) | Full width, under the header; icon + one sentence + optional link. Among a page's own text it has the corners of a card: 1px border, radius 8, padding 12 16 | Info, warning, danger | Critical banners can't be dismissed. Used for the runbook's status message (plan 3.8) |
| Skeleton | Surface-2 blocks with the content's shape and size; radius 4 for lines, 12 for media | | Sweep per 6.2 |
| Empty state | See 7.1 | | |
| Keycap (`<kbd>`) | `mono-sm` at 12px, surface-2, 1px border-strong plus a 2px bottom border (a keycap edge), radius 4, min width 20 | | |
| Avatar | Circle, 32/48/96, 1px border ring | | Fallback: the first letter on surface-3 |
| LIVE indicator | 8px static `--sp-live` dot + "LIVE" in `eyebrow` | | Never pulses |

**Commerce and buyer**

| Component | Anatomy and sizes | Specific states |
|---|---|---|
| Game card (store) | 3:4 capsule (radius 12), `h3` name, price line in `mono`, platform icons (official Windows and Apple marks at 16px) | Hover lift; the focus ring wraps the whole card; pre-launch shows a "Coming soon" chip in `--sp-game` and "Notify me" instead of a price; with a code in session the price line shows the struck list price in text-3, then the code price |
| Game hero | Key art at 21:9 (desktop) or 4:5 (mobile) with the legibility fade over its bottom third (3.3); the game wash behind; title `display-xl`; the 2px game-accent rule; one-line pitch `body-lg`; price block; Buy | Pre-launch: notify-me form replaces Buy. Horror: the content notice row under the pitch |
| Content notice (horror, plan 14.1) | A surface-1 row with a 1px border, radius 8, a 16px `Info` icon and "Content notice: {descriptors}" in `body-sm` text-2 (descriptors from the game team, 3.6) | On the trailer the same line sits over the poster frame, and the trailer plays only after "Play trailer" is pressed |
| Price block | List price struck through in text-3 `mono` (only when a code applies); price in `mono-xl`; a code chip "Code MAYA · 10% off" (the percentage from `code_discount_bps`) with a "Remove code" ghost link; tax note `body-sm` text-2: "Plus sales tax or VAT where it applies, calculated at checkout." for tax-exclusive prices, "Includes VAT where it applies." for tax-inclusive ones (O6, read from config) | No code: a "Have a creator code?" ghost link opens a code field. Link-applied code: no free-text field while it is locked (plan 6.1). Own code: error "You can't use your own code", full price. Unknown code: "That code doesn't exist. Check the spelling." |
| Buy button | Primary, 48px, label "Buy for $26.99" | Owned already: becomes secondary "In your library". Checkout paused by kill switch: disabled with "Sales are paused for a moment. Try again soon." |
| Notify-me form | Email input + "Notify me at launch" (secondary, primary if pre-launch Buy is absent); consent line `body-sm`; invisible Turnstile | Success: "Check your inbox to confirm." Already confirmed: "You're on the list." Rate-limited: "Too many tries. Wait a minute, then try again." |
| Checkout steps | Narrow column (480px); "Step 1 of 3" in `eyebrow`; email, then 6-digit code, then summary with the EU/UK express-consent checkbox where it applies; "Continue to payment" primary | Session expired: "Checkout timed out. Nothing was charged. Start again." |
| Order status (thank-you page) | Skeleton with "Confirming your payment…" while polling; then "It's yours." with Download and the activation steps | Still unconfirmed after 60s: "Still confirming. We'll email you the moment it's done. Nothing else to do." |
| Library item | Capsule thumbnail, name, version, platform select (Windows, macOS where shipped), Download primary, "Devices: 2 of 3" link, "Request refund" ghost with its eligibility line | Preparing download (loader); link expired ("Get a fresh link"); refund requested; refunded ("Refunded on 12 Jan 2027", Download gone); revoked after a dispute |
| Refund flow | Dialog: the eligibility result in one sentence, then the action | Each outcome in plan 6.6 has its own copy (9.3). Declined shows the "The game doesn't work" and "Legal rights" paths as secondary buttons |
| Device approval card (`/activate`) | 8-character field in `mono-xl` (auto-uppercase, auto-hyphen, paste-friendly); after a valid code, a card showing game, platform and device name; "Approve this device" primary; "That's not me" secondary | Wrong code: shake plus "That code didn't match. Check the code on your game screen." Expired: "That code expired. Your game will show a new one." Approved: check mark plus "Approved. Head back to your game, it'll pick this up in a few seconds." Device limit reached: list of devices with "Remove" |

**Creator dashboard and `/c`**

| Component | Anatomy and sizes | Specific states |
|---|---|---|
| Code chip | The streamer's code in `mono-xl` (dashboard) or `mono-lg` (cards), surface-2, border-strong, radius 8, copy icon on the right; the whole chip is one button labelled "Copy code MAYA" | Copied (6.2). Shortcut hint `c` shown as a keycap on `lg` screens |
| Copy field | Read-only `mono` text, truncated in the middle so the domain and the code stay visible, plus a Copy button | Masked variant for secrets (overlay URL): `streamerpay.example/o#••••••••` with Reveal; Reveal is disabled in streamer-safe mode, Copy still works |
| Game link rows | Game dot + name, copy field with `/games/<slug>?code=MAYA`, keycap `1`, `2` or `3` | Pre-launch: label "Notify-me link" |
| Tagged-link maker | Game select + tag input (a-z, 0-9, `-`, `_`, max 32; typed capitals are lowercased as you type) + resulting copy field; "Copy link for this video" offered on detected videos | Invalid tag: "Letters, numbers, - and _ only." |
| Money figure | `mono` at one of four sizes; `$` and two decimals | Count-up (6.2); masked (8.1); negative in `--sp-danger` with an icon and a sentence; zero shows `$0.00` in text-3 |
| Money state chip | Pill, height 24, padding 0 8, 14px icon, `body-sm` 500 label; the opaque 14% fill and state-colour text from 2.3 (Paid is solid, Reserved is an outline) | Tooltip explains the state in one sentence (9.4) |
| Balance summary | The cleared total in `mono-display` with "Cleared, ready for your next payout"; beside it smaller tiles for Pending, Held, and Reserved (Reserved only before the first payout) | Empty: all `$0.00` plus the empty-state line. Negative: the danger figure with the netting sentence |
| Payout bar | Label above (`body`, e.g. "3 more horror sales to your payout"); an 8px pill track on surface-3 outlined 1px in border-strong; cleared segment solid `--sp-money-cleared`; pending segment in diagonal `--sp-money-pending` stripes (4px stripe, 4px gap, so it never relies on colour alone); a 2px `--sp-text` threshold tick; figures below in `mono-sm` ("$18.40 of $25.00 · oldest sale turns 30 days on 12 Jan"). The track spans $0 to the larger of the threshold ($25 before the first payout, $50 after) and cleared plus pending; the tick marks the threshold | Before first payout (shows the larger of sales or buyers still needed, plus the 30-day date, plan 9.10); regular (cleared + pending against $50 and the next batch date); ready ("You're in the 1 Feb batch"); bank details needed (primary "Add bank details"); some money held (a held note with a link); empty ("Your first sale starts this bar."); masked (dollar labels hidden, the bar and sale counts stay) |
| Sale list | Table: Game (dot + name), Date, State chip, Amount (right-aligned `mono`), Note (reversal reason). No buyer data, ever (plan 10.6) | A reversal is its own row with a negative amount, both rows visible, the note says why. Empty, skeleton rows, error banner with Retry |
| Fix-link card | Top of Home when present; 4px accent rule on the left; title "Your link is missing on '{title}'"; the exact text to paste in a `mono` block; Copy; "We'll re-check automatically." | Open, checking (loader + "Checking your description…"), fixed (success icon, "Fixed. You're getting credit.", dismisses after 3s). Ambiguous matches never show a card (plan 10.4) |
| Content row | 16:9 thumbnail (96px wide), title, platform icon, date, link-health chip, credited sales count, "Copy link for this video" | Link health: Working (success), Missing (warning), Checking (info), Code only (neutral, for Shorts, plan 10.5) |
| Notify-me counter | Per game: game dot + name, the count in `mono-xl`, "confirmed sign-ups" | Zero: "0 sign-ups. Drop your link in chat and watch this move." |
| Invite card | Always on Home (plan 9.4); `UserPlus` icon, title, body, action | Locked: `Lock` icon, "Go live with your own link once to unlock invites." Unlocked: invite link copy field, "Copy a ready-to-send DM", the terms in one line ("When someone buys with their code, we pay you 5% of that sale after sales tax and card fees. It never comes out of what they earn."). With earnings: the combined referral total by state and the count of recruits who signed up and activated, never per-recruit figures (plan 12.6) |
| Tool cards | Chat-bot lines (tabs: Nightbot, StreamElements; each command in a copy field); overlay (masked URL, Copy, "Send test alert", "Regenerate URL", position and counter settings, Calm alerts switch, a 16:9 preview); in-game badge (position, size S/M/L, opacity 80-100%, on/off, sale flash on/off, live preview) | Regenerate opens a confirm: "The old URL stops working right away. Paste the new one into OBS." Test alert shows a toast "Test alert sent. Check OBS." |
| Position picker | 16:9 preview with a neutral sample frame; five targets for the overlay alert and counter (four corners and top centre), four for the badge (corners only, 8.4); each target is a button | Arrow keys move the selection; the selected target shows the accent outline; the alert and counter can't share a target |
| Recap card (plan 9.10) | On Home under the fix-link cards until the next stream, and on the Content row of its stream or video: `h4` "Last stream: {title or date}"; credited sales and money pending for the stream window in `mono-lg`, each with "your average: {x}" in `body-sm` text-2 (the 5-stream average); the payout-bar line; any link-fix text in a `mono` block with Copy | Masked in streamer-safe mode (counts stay). No sales: "No sales from this one yet. Sales can arrive for days after a stream." Money only ever counts up (6.3) |
| Perks card (plan 9.11) | On Tools: two switches, "Early builds" and "Live now slot on game pages", each with one line on what it does | Not yet a proven seller: the switches are replaced by "Unlocks once you've cleared {{proven_seller_min}} in commission from different buyers." Limited tier: "Live now" stays off with the reason (plan 9.2) |
| Milestone card and Unlocks list | 360px card: 56px icon tile (surface-3, pixel in the corner), `eyebrow` "UNLOCKED" in accent, `h4` title, `body-sm` line, optional action, close. The Unlocks list on Home keeps every milestone with its date | Masked in streamer-safe mode (no amounts). At most one card per page view; several at once merge into one card with a count |
| Streamer-safe toggle | Top-bar button, `EyeOff` plus "Streamer-safe"; when on, a 2px accent line across the top of the viewport | See 8.1 |
| Optional-call card | Shown only to top-fit creators (plan 9.1, P35); secondary button to the founder's booking page | Dismissable |

**Ops console**

| Component | Anatomy and sizes | Specific states |
|---|---|---|
| Data table | Sticky header; rows 40px (32px compact); no zebra stripes; row hover surface-2; selected row has a 2px accent bar on the left; numbers right-aligned in `mono-sm`; sort arrows in the header | Empty, skeleton, error with Retry; filters shown as removable chips above the table |
| Command palette | 640px wide, 20vh from the top, `cmdk`; search across creators, leads, orders (by ID), batches and sections | "No results for 'xyz'." |
| Queue split view | List (400px) beside the detail; evidence in collapsible sections; actions in a fixed footer | Empty: "Queue's clear." Each item shows its rule-based default and its deadline (plan 14.2, P36) |
| Kill switch row | Name, one-line effect, a switch, and a state chip: Running (success) or Paused (warning) | Changing it opens a confirm that requires a reason (it goes to the audit log) |
| Payout batch stepper | Draft, Approved, Exported, Paid as text steps with check icons | Failed transfers listed under the batch with the bank's reason |
| CSV import | Dashed border-strong dropzone on surface-1; column mapping selects; outcome tiles (New, Duplicate, Bad domain, Suppressed) in `mono-lg`; primary "Import 212 leads" with the count in the label | Parse error names the row and the column |
| Audit diff | `mono-sm` in `--sp-text`; removed lines on the danger chip fill with `−`, added lines on the success chip fill with `+` (2.3; sign and colour together) | |
| Variant review (plan 11.6) | Per step, up to 3 approved variants plus drafts; selecting one shows the rendered email in a 600px frame and a 375px frame (light and dark tabs) beside its slot list and the draft-validator result; Approve (primary) and Retire (secondary) in the fixed footer; once it has sends: sends, fast-signal rate and harm rate in `mono-sm` | Approve is disabled with "Retire one first: at most 3 approved per step." when 3 are approved; a validator failure blocks Approve and names the offending text |
| Metrics (plan 11.8) | No charts in v1. Each metric is a tile (label, value in `mono-lg`, its window in `body-sm` text-2, e.g. "engaged within 14 days of E1") above a plain data table by weekly or monthly cohort (cohort, size, count, rate) | A cohort whose window has not closed shows "open" in text-3 instead of a rate |
| Environment strip | Staging only: a 24px info-coloured strip across the top reading "STAGING" | Production shows nothing |

### 7.3 Surface blueprints

**Public header and footer.** Header: 64px tall on `--sp-bg` with a 1px `--sp-border` bottom line; the wordmark (links home) on the left; on the right "Games", "For streamers" (links to `/join`; "Dashboard" when a creator is signed in), "Help", and "Library" (asks for the email code when signed out). Below `md` the links move into a menu icon button. No search in v1. Footer: help, terms, privacy, disclosure guidelines, about, contact, the company's legal name and postal address, and a theme select (Dark, Light, System) for visitors who are not signed in.

**Storefront home.** One `display` line, a sub-line in `body-lg`, then the three game cards in a row (one column on mobile). Below: a short "For streamers" band with the money pitch (9.4) and "Sign in with Twitch or YouTube" as its only button (primary; it links to `/join`, where the platform is chosen). No carousel, no newsletter pop-up.

**Game page (`/games/<slug>`).** In order: hero (key art, title, pitch, price block, Buy or notify-me, the content notice for horror), screenshots and trailer (click to play), "Live now" strip for proven sellers (plan 9.11; avatar, channel name, LIVE dot; it links to the channel and never applies a code), a few short feature lines, system requirements table, platforms, the refund rule in one line ("Refund within 14 days if you've played under 2 hours", from the game's config), studio credit. A persistent bottom bar on mobile carries the price and the Buy button once the hero scrolls away.

**Checkout and thank-you page.** Our steps (email, code, summary, consent) sit in a 480px column on bg with the game capsule and price summary beside it on `lg`. "Supporting: MAYA" shows when the code came from a `/c` page or a link. Payment happens on Stripe Checkout: in Stripe's branding settings set our icon, logo, background `#0E1013` and button `#FFD23F`, and pick the plainest sans and the shape closest to an 8px radius that Stripe offers. Check that Stripe renders dark text on the yellow button.

**Library.** A list of owned games (library items), then "Manage devices" and help links. Empty: "No games yet. That's fixable." with a link to the store. Manage devices: per game, a data table of devices (device name, platform, last seen) with a "Remove" button each, which opens a confirm: "Remove {device}? It will need to activate again." Creators reach the same library for their creator, playtest and early builds.

**Buyer account.** Email (read-only), theme and motion settings, "Export my data" (a JSON download), and "Delete account" in a danger zone at the bottom (destructive confirm that says orders and receipts are kept as the law requires).

**`/activate`.** A single centred card on bg, 480px wide: the 8-character field, then the approval card. Nothing else on the page; the user is mid-game and wants to get back.

**`/join` and sign-up.** `/join` shows the pitch in three short lines and the two platform buttons; the click is required (plan 11.2). With `?ref=`, the recruit sees "Referred by {channel}. Their share is paid by StreamerPay and doesn't reduce your earnings." (plan 12.1). After OAuth, one screen: the code reveal (6.2), the five-line terms summary (9.4), "I agree", and under it, as under the channel check below, "Wrong account?" with "Sign out", which leads back to `/join`. Then the dashboard opens on Home.

**YouTube channel check** (plan 9.1, T35; after Google sign-in, before the terms screen). The 480px column on bg, two steps. Step 1: "Paste your channel link" (input; accepts `youtube.com/@handle`, `/channel/UC…` and custom URLs); error "We couldn't find that channel. Paste the link from your channel page." Step 2: the channel's avatar and name to confirm ("Not your channel?" goes back), the code (for example `SP-7K2Q`) in a code chip in `mono-xl` with Copy, the line "Add this code anywhere in your channel description, then press Check. You can remove it once you're verified.", and "Check now" (primary). States: checking (loader, "Checking your description…"); not found ("We don't see it yet. YouTube can take a minute to update. Try again."); rate limited (9.3); a check started again in another tab ("Your code has changed. Put this one in your description, then press Check now.", with the new code); verified (success icon, "Channel verified. You can remove the code now.", then the terms screen). The code is shown on screen only, never emailed. A creator who has a code from Twitch adds their YouTube channel with the same two steps, from Settings and the first time they sign in with Google; under them it says "You can also do this later, in Settings." with "Not now".

**Dashboard Home**, top to bottom: fix-link cards (if any), the latest recap card (until the next stream, 7.2), the code chip and the three game link rows, the tagged-link maker, notify-me counters (before launch) or the balance summary and payout bar (after), latest content, the invite card, the Unlocks list. Money, Content, Tools, Invite and Settings each have their own page with the full module. Settings: theme (Dark, Light, System), motion (System, Reduce, Full), keyboard shortcuts on/off, streamer-safe auto mode, channels (each one they have proved, linked; "Connect your YouTube channel"), email preferences, one-click pause ("Pause emails for 30 days", then "Paused until 12 Jan" with "Start emails again"), payout details (only once money is pending, plan 9.4), terms, data export, "Sign out" and "Sign out everywhere", delete account (in a danger zone at the bottom). A ruled list: each part's name on the left from `md` up, its controls on the right; every control saves at once.

**Payout details** (plan 7.4, 9.4). A Settings section, shown once money is pending and linked from the payout bar's "Add bank details": legal name, country select, then the bank fields for that country (IBAN; US routing and account number; otherwise SWIFT/BIC and account number), each validated on blur; "Save payout details" (primary). Saving sends a Confirm email (10.2) each time: the first details count once its link is opened, or 7 days after it. A country on the blocklist shows "We can't send payouts to this country yet." and can't be saved. Saved details show the name as `M••• L•••` and the account as `•••• 4821`, with "Change", which asks for a fresh Twitch or Google sign-in, needs the link in that email, and says before saving: "Changing bank details holds your next payout for {{bank_change_hold_days}} days." Streamer-safe mode hides the whole section.

**`/c/<handle>`.** Platform chrome, no per-streamer colours or custom CSS in v1 (keeps every page trustworthy and on brand). In order: avatar (96px), display name, channel link, a "Code MAYA applied" banner, the Twitch live embed when live (16:9, `parent` set to our domain), the three game cards with the code applied (or notify-me), latest detected videos, and the referral link in the footer once unlocked. OG image per page (12.5).

**Kit assets (plan 9.9).** Generated per streamer and game in the same system: Twitch panel image 320px wide (game capsule crop plus the code in `mono-xl` on Natt); title template and description block as copy fields; an on-screen code card for Shorts (transparent PNG 900×240, Natt panel at 92%, the code in JetBrains Mono, meant to sit in the upper middle of the frame, clear of the bottom 20% and the right edge where Shorts puts its buttons).

**Help pages.** 680px text column, `body-lg`, h2 sections, a sticky "On this page" list on `xl`, and a search field at the top of the help index. The AI assistant opens in a side sheet (bottom sheet on mobile) with the same chat styling as everything else: user turns on surface-2, assistant turns on bg, no avatars, no typing animation beyond the three-pixel loader. The terms, privacy, refund-policy, disclosure-guidelines (`/disclosure`, plan 9.9), about and contact pages use the same layout; legal pages show their version and date under the `h1`, and a DRAFT banner (warning) until the lawyer's text replaces them.

**Contact support** (plan 14.1). In the help layout: topic select ("The game doesn't work", "Refunds", "Activation and devices", "Something else"), order select (the buyer's orders), message textarea, and "Attach crash logs and system details" (a checkbox, on by default for "The game doesn't work"); "Send" (primary). Success: "Sent. We'll reply by email." The assistant's hand-over opens this form pre-filled.

**Unsubscribe and email preferences** (plan 3.7, 11.2). Public pages reached by a signed link, no sign-in. The footer link opens a page with one sentence and one "Unsubscribe" button (a GET never changes anything, so link scanners can't unsubscribe anyone); the one-click header unsubscribes with no page. Afterwards: "You're unsubscribed. Receipts and payout notices still arrive." and the preference switches (News and invitations, Tips, Recaps) with "Save".

**Error pages.** 404: "This page respawned somewhere else. Or it never existed." plus links to the store and help. 500: "Something broke on our side. Nothing was charged." plus Retry. Both use the empty-state layout.

**Ops console.** Sidebar (Queue, Leads, Creators, Releases, Disputes, Payouts, Reconciliation, Messages, Kill switches, Settings, Audit log, per plan 14.2, with Metrics (plan 11.8) after Messages and Games (IGDB and Twitch category IDs, plan 10.1) after Releases); a top bar with the command palette trigger, the environment strip and the signed-in founder. Density defaults to compact. Settings is a read-only table of the agreed terms with their config keys in `mono-sm`.

---

## 8. Gamer-native details

### 8.1 Streamer-safe mode
Streamers open their dashboard on stream all the time. Streamer-safe mode makes that safe.

- **What it hides:** every money amount (balances, sale amounts, payout bar dollar labels, per-sale examples, referral totals, milestone amounts), payout details, the account email, and the overlay URL (Reveal disabled; Copy still works because the clipboard is not on stream).
- **How it hides:** masked values are replaced, not blurred (blur can be reversed and still shows how many digits there are). The mask is always `$ ••••` in `--sp-text-3`, the same width whatever the value. Masking happens before render, so the real value never sits in the DOM while the mode is on.
- **What stays:** codes, links, sale counts, notify-me counts, states, dates. None of these reveal earnings.
- **Turning it on:** the top-bar toggle, or press `s`. Instant.
- **Turning it off:** a click or `s` when not live. While live, it needs a 1-second hold (the hold-to-reveal bar, 6.2), so a stray key press on stream reveals nothing.
- **Automatic (default on, switchable in Settings):** it turns on when the platform sees the streamer live (`live_status`, plan 10.1 and 10.2, including YouTube's "maybe live") and stays on until they turn it off.
- **While on:** a 2px accent line across the top of the viewport and the toggle reads "Streamer-safe on", so the streamer can see at a glance that it's safe to share the window.
- Count-ups, milestone cards and toasts respect the mode.

### 8.2 Keyboard shortcuts
Shortcuts are shown as keycaps next to the controls they trigger (on `lg` screens) and in a `?` sheet styled like a game's controls screen. Single-key shortcuts don't fire while typing in a field, while a dialog is open (except `Esc`) or with Ctrl, Alt or Meta held (except the palette), and can be switched off in Settings (WCAG 2.1.4). Match on `event.key`, so `?` works on any keyboard layout. After `g`, the next key within 1 second completes the sequence and does not fire its own single-key action (`g` then `c` goes to Content and copies nothing); after 1 second the sequence is dropped. The sidebar's keycaps show once `g` is pressed, on all links, and on a link while it is pointed at or focused; all other keycaps always show. A game row's keycap hangs in the page's margin, so the copy fields stay in line. Where a key's control is on the page, the key presses it; on another page `c` and `1`-`3` copy all the same and a toast says what ("Copied your code, MAYA.").

**Dashboard**

| Keys | Action |
|---|---|
| `?` | Show shortcuts |
| `c` | Copy your code |
| `1` / `2` / `3` | Copy the link for game 1, 2 or 3 (in dashboard order) |
| `t` | Open the tagged-link maker |
| `s` | Streamer-safe on; hold `s` for 1 second to turn it off while live |
| `g` then `h`, `m`, `c`, `t`, `i` or `s` | Go to Home, Money, Content, Tools, Invite or Settings |
| `Esc` | Close a dialog or sheet |

**Ops console**

| Keys | Action |
|---|---|
| `Ctrl+K` / `Cmd+K` | Command palette |
| `/` | Focus the table filter |
| `j` / `k` | Next / previous row or queue item |
| `Enter` | Open the selected item |
| `x` | Select or deselect the row |
| `Esc` | Close the detail or dialog |
| `g` then `q`, `l`, `c`, `r`, `d`, `p`, `m`, `k` or `a` | Queue, Leads, Creators, Releases, Disputes, Payouts, Messages, Kill switches, Audit log |
| `?` | Show shortcuts |

**NEVER on a shortcut:** approving or exporting a payout batch, marking paid, refunds, suspensions, kill switches, referral corrections, publishing a release, regenerating an overlay URL. These always go through a dialog whose button names the action (7.2). Recommended, for the plan: a passkey re-check before approving a batch or marking it paid (Appendix B).

### 8.3 OBS overlay rules (plan 9.7)
- **Transparent background.** The page sets `html, body { background: transparent; margin: 0; overflow: hidden; }`, matching OBS's default browser-source CSS, so streamers don't need to add any custom CSS. It always uses the dark tokens, whatever the streamer's dashboard theme.
- **One source, full canvas.** The streamer adds `/o#<token>` as a browser source at 1920×1080 (the canvas size), and positions the alert and counter in the dashboard's preview, not in OBS. Layout scales with the source height: the root font size is `calc(100vh / 67.5)`, which is 16px at 1080p, and every size below is given at 1080p.
- **Safe placement.** Positions: the four corners and top centre, each inset 48px from the edges. Nothing ever covers the centre 60% of the frame. Maximum footprint: alert 600×140px, counter 280×112px.
- **Alert anatomy.** Panel: Natt at 92% opacity, 1px `rgb(238 240 242 / 0.12)` border, radius 12, 4px accent rule on the left, padding 20×24. Line 1: "Someone just got {game}" in Familjen Grotesk 600 at 30px, Snö. Line 2: "with code MAYA", where "code" is Dimma at 24px and MAYA is JetBrains Mono 600 at 28px in the accent. Several sales close together: "3 people just got {game} with code MAYA" (the count rolls instead of re-entering). Before launch: "New launch sign-up for {game} · code MAYA".
- **Alert queue.** A new sale for the game whose alert is on screen bumps its count and restarts `--sp-hold-alert` once, so no alert stays longer than twice the hold. A sale for another game queues as its own alert. The queue holds at most 3 alerts; further sales merge into the queued alert for their game. The overlay shows at most one alert at a time.
- **Counter anatomy.** Same panel without the accent rule. A Dimma uppercase label at 18px, 600, tracking 0.08em ("SALES THIS STREAM", "SALES TODAY", "SALES ALL TIME" or, before launch, "LAUNCH SIGN-UPS") over the number in JetBrains Mono 500 at 40px. "Today" runs midnight to midnight in the streamer's saved time zone (4.3).
- **Never:** price, country, earnings, buyer names or any money figure. The payload has no such fields (acceptance test 37), so the design has no slot for them.
- **Test alerts** carry a "TEST" outline chip at the top right of the panel.
- **Legibility over gameplay.** Text sits on the 92% panel, never straight on the game; minimum 24px at 1080p for the alert text and the counter number, 18px for the counter's uppercase label; no text shadows, no backdrop blur (unreliable in OBS and costly while a game is running); no `text-3`.
- **Silent.** No sound in v1 (default). Streamers already run sound alerts from their own tools.
- **Calm alerts** (dashboard setting, default off): fade-only entrance and exit, no travel.
- **Light on CPU.** No web fonts beyond two subset files (Familjen Grotesk 600 and JetBrains Mono 500, Latin), no framework runtime, no animation while idle (12.4).

### 8.4 In-game badge and SDK screens (plan 8.6, 9.6)
All sizes are at a 1920×1080 reference and scale with the game's vertical resolution.

**Badge**
- Anatomy: Natt panel (opacity 80-100%, default 90%), 1px Snö border at 12% opacity, radius 8, padding 0 12px; the brand pixel; "Code" in Dimma; the code in JetBrains Mono 600 in Snö; the site in Dimma; an "AFFILIATE" tag in Dimma `eyebrow` (disclosure, plan P15). Text comes from the API and is never baked into the game.
- Sizes: S height 32px (code 16px, tag 12px); M height 40px (code 20px, tag 12px), the default; L height 52px (code 26px, tag 14px). M at 1080p is still readable in a 720p stream.
- Position: four corners, inset 48px. The game team sets the default corner where its HUD is not; the streamer can change it.
- Opacity floor 80% (2.4). The text is always fully opaque; only the panel fades.
- Hotkey: `F8` (default; game teams may remap it if the game uses F8). No default controller binding, because any binding would collide with gameplay; the toggle is also in the SDK settings screen.
- Sale flash (off by default): see 6.2. Never shows a price or amount.
- Hidden during cutscenes through `SetBadgeVisible(false)`.

**SDK screens** (activation, update prompt, badge settings, EULA): built from the same tokens (`tokens.engine.json`, 12.1).
- Text at least 28px at 1080p for couch distance; headings 40px; the activation user code in JetBrains Mono at 64px in two groups of four.
- Controller-friendly focus: every focusable element is at least 64px tall; the focused element gets a 4px accent outline with a 4px gap, a surface-3 fill and a 1.04 scale (120ms ease-out; no scale when the game's reduce-motion option is on). Unfocused elements are surface-2 with a 1px border. Focus is never invisible, even with a mouse.
- Navigation: one column, d-pad and stick move focus, initial focus on the primary action, no focus traps. Confirm and back glyphs follow the active input device (Xbox A/B, PlayStation Cross/Circle, keyboard Enter/Esc) and are shown inside the button labels.
- Activation screen: the user code, the address `streamerpay.example/activate`, and "Sign in on your phone or computer and type this code." A QR code may link to `/activate` without the code; the code is always typed (plan 8.2).
- Update prompt: "Update ready: v1.3.0" with notes in `body` and "Download" (opens the browser) and "Later". Required updates say "This version is no longer supported. Download v1.3.0 to keep playing."

### 8.5 Chat command replies (plan 9.8)
Plain text, under 200 characters, one line, ASCII only (some bots mangle typographic characters), no emoji, no all-caps, the answer first, the disclosure last. The discount figure comes from config (`code_discount_bps`), never hard-coded. Examples with Maya (character counts measured):

| Command | Reply | Length |
|---|---|---|
| `!code` | `Use code MAYA for 10% off any of our games: streamerpay.example/c/maya (Maya earns a commission)` | 96 |
| `!game` (live in a game category) | `Maya is playing {game}. Code MAYA gets you 10% off: streamerpay.example/games/horror?code=MAYA (Maya earns a commission)` | 114 + game name |
| `!game` (no game detected) | `Maya's games, code applied: streamerpay.example/c/maya (Maya earns a commission)` | 80 |
| `!earn` (unlocked) | `Stream our games, get 30% of each sale after sales tax and card fees. Join via Maya: streamerpay.example/join?ref=MAYA (Maya earns a referral share, paid by us)` | 160 |
| `!earn` (unlocked, short form) | `Get 30% of each sale after sales tax and card fees on our games. Join: streamerpay.example/join?ref=MAYA (Maya earns a referral share, paid by us)` | 146 |
| `!earn` (locked) | `Stream our games, get 30% of each sale after sales tax and card fees. Free to join: streamerpay.example/join` | 108 |

The locked `!earn` reply has no disclosure because no one earns from that link (it carries no referral code); see Appendix B 5.

Test every template at the longest display name (25 characters), code (20), game name (30) and the final domain (O12). If a reply would pass 200 characters: for `!game`, drop the discount clause ("Code MAYA gets you 10% off") first (at those limits the live `!game` reply measures 218 with it and 174 without, on the placeholder domain); for `!earn`, use the short form (183 at those limits). Never drop the disclosure or the "after sales tax and card fees" qualifier. If a reply still passes 200, the test fails and the template is rewritten.

---

## 9. Voice and copy

### 9.1 How we sound
A gamer talking to a gamer: direct, plain, a little playful, never hyped. Short sentences. Verbs first on buttons. Exact numbers. We explain money the way a friend who's good with money would.

- **Language:** UI copy is in US English (prices are in US dollars and most of the audience reads US English). Sentence case. No exclamation marks except one in a milestone card.
- **Allowed sparingly:** gamer vocabulary where it's natural ("GG" on a milestone, "respawned" on the 404, "patch notes" on the update prompt). Never memes that date fast, never "epic", "insane" or "let's gooo".
- **Never say "for gamers"** anywhere. Show it instead.
- **Use the words people use:** "your games" (not "entitlements"), "sale" (not "conversion"), "code" and "link" (not "attribution"), "payout", "cleared", "held". Internal words stay internal.
- **Numbers come from the ledger.** In templates every figure is a slot (`{{pending_total}}`, `{{per_sale.horror}}`), filled by code (plan 11.5). Copy never rounds up, and "about" is used only for per-sale examples.
- **No humour in errors that involve money, refunds, payouts or account access.**

### 9.2 Buttons

| Say | Not |
|---|---|
| Buy for $26.99 | Purchase now |
| Notify me at launch | Subscribe |
| Sign in with Twitch | Connect your account |
| Copy code / Copied | Click to copy |
| Make a link | Generate tracking URL |
| Send test alert | Trigger test event |
| Approve this device | Authorize |
| Request refund | Submit refund request |
| Add bank details | Complete payout onboarding |
| Invite a streamer | Grow your team |
| Pause emails for 30 days | Manage notification preferences |

### 9.3 Empty states, errors and success
Errors have three parts: what happened, whether money moved, what to do next.

| Where | Copy |
|---|---|
| Sale list, empty | **No sales yet.** Your first one shows up here the moment it happens. [Copy your link] |
| Content, empty | **No streams spotted yet.** Go live with one of our games and it shows up here. |
| Notify-me counter, zero | **0 sign-ups.** Drop your link in chat and watch this move. |
| Library, empty | **No games yet.** That's fixable. [Browse games] |
| Console queue, empty | **Queue's clear.** Go play something. |
| Own code at checkout | You can't use your own code. |
| Checkout timed out | Checkout timed out. Nothing was charged. Start again. |
| Payment failed (back from Stripe) | Your payment didn't go through. Nothing was charged. Try another card. |
| Wrong activation code | That code didn't match. Check the code on your game screen and try again. |
| Rate limited | Too many tries. Wait a minute, then try again. |
| Network | Can't reach StreamerPay. We'll retry in 10 seconds. [Retry now] |
| Refund, instant | Refund approved. The money is on its way back to your card; banks take 5-10 days. The game is removed from your library. |
| Refund, needs sync | Open the game online once so we can see your playtime, then try again. |
| Refund, declined | This order is past the {{refund_window_days}}-day window or over {{refund_max_play}} of play. If the game doesn't work, or you have a legal right to a refund, tell us here. |
| Refund, sent for review | Request received. We'll email you when it's decided, usually within 3 days. You can keep playing in the meantime. |
| Refund, waiting for sync after 48 hours | We still can't see your playtime, so a person will look at this. We'll email you when it's decided. |
| Refund, played by a clock that was wrong | We couldn't count all of your playtime, so a person will look at this. We'll email you when it's decided. |
| First sale (milestone) | **First sale.** {{amount}} is pending and clears on {{clears_on}}. |
| First sale cleared (milestone) | **First sale cleared.** {{amount}} is yours. GG. |
| Payout sent (milestone) | **Payout sent.** {{amount}} is on its way to your bank. |
| Invite unlocked (milestone) | **Invites unlocked.** Know a streamer who'd like this? When someone buys with their code, we pay you 5% of that sale after sales tax and card fees. It never comes out of what they earn. |
| Link fixed | Fixed. You're getting credit for this one. |

### 9.4 The money pitch
The pitch always says **"30% of each sale after sales tax and card fees"** (T20). **NEVER** "30% of the price", "30% of every sale" without the qualifier, "earn up to", "passive income", "guaranteed", or any income claim.

| Context | Copy |
|---|---|
| The pitch | Get 30% of each sale after sales tax and card fees. On {{game.horror.name}} that's about {{per_sale.horror}} a copy. Free to join. |
| Launch boost (T18) | Your first 5 cleared sales from different buyers pay 50% of each sale after sales tax and card fees instead of 30%. |
| Payouts (T25, T26) | First payout from {{first_payout_min}}, then monthly from {{payout_min}}. Paid by bank transfer; we cover the transfer fee. |
| Referral (T17, T51, T52) | Invite another streamer. When someone buys with their code, we pay you 5% of that sale after sales tax and card fees. It never comes out of what they earn. |
| Pending, tooltip | In the {{refund_window_days}}-day refund window. Clears on {{clears_on}}. |
| Reserved, tooltip | Counts toward your first payout once it's {{first_payout_min_age_days}} days old and you have sales from {{first_payout_min_buyers}} different buyers. |
| Held, tooltip | We're running a check: {{hold_reason}}. On hold since {{held_on}}. Nothing to do unless we email you. |
| Cleared, tooltip | Yours. It goes out with your next payout. |
| In payout, tooltip | On its way in the {{batch_date}} batch. |
| Paid, tooltip | Sent on {{paid_on}}. Bank reference {{bank_ref}}. |
| Reversed, tooltip | The buyer got a refund, so this sale was cancelled. Both lines stay here so the math adds up. |
| Negative balance | Your balance is below zero after a refund on a sale we'd already paid you for. We'll take it out of your next earnings. We never take money from your bank. |

**The five-line terms summary** on the sign-up screen (plan 9.1). Draft until the lawyer's creator terms exist (T52); each figure is a config slot:
1. Free to join. No fees, no targets.
2. You get 30% of each sale after sales tax and card fees made with your code or links.
3. Your first {{boost_sales}} cleared sales from different buyers pay 50% of each sale after sales tax and card fees.
4. Sales clear after the {{refund_window_days}}-day refund window. A refund takes the commission back. First payout from {{first_payout_min}}, once your sales are {{first_payout_min_age_days}} days old and come from {{first_payout_min_buyers}} different buyers, then monthly from {{payout_min}}, by bank transfer.
5. No buying with your own code, no coupon sites, and say on stream that you earn a commission. [Read the full terms]

**Referral words to avoid** (T52): "team", "downline", "upline", "ranks", "levels", "network", "recruit" (in UI; fine internally). Say "invite" and "streamers you invited".

**Disclosure line** (plan 9.9), whichever is true:
- The creator bought the game: "I earn a commission when you buy with my code."
- The creator plays a free copy: "I earn a commission when you buy with my code, and I got this game for free." The text kit shows this one to everyone who has a creator copy.

---

## 10. Emails

Same system, in email-safe HTML, built with React Email (`packages/emails`, plan 3.4).

### 10.1 Build rules
- Table-based layout, inline styles (React Email does this), a 600px container, one column, `role="presentation"` on layout tables, `lang` on `<html>`.
- Light by default: outer `#F6F5F2`, container `#FFFFFF`, text `#15181C`, secondary `#454B53`, footer `#5A6068` (5.82:1 on the outer background), border `#DAD7D0`, links `#6E5300` underlined. Hex values come from `tokens.email.ts` (12.1), because most email clients don't support CSS variables.
- Dark mode: `<meta name="color-scheme" content="light dark">` and `supported-color-schemes`, plus a `@media (prefers-color-scheme: dark)` block that swaps to the dark tokens (honoured by Apple Mail and some others). Gmail and Outlook may invert colours their own way: avoid pure black and pure white, and give the wordmark image a version that works on both.
- Fonts: Familjen Grotesk via React Email's `<Font>` (only some clients load it), falling back to `-apple-system, "Segoe UI", Helvetica, Arial, sans-serif`. Numbers and codes in `"JetBrains Mono", SFMono-Regular, Menlo, Consolas, monospace`.
- Type: h1 24/32 600, body 16/24, small 14/20, footer 14/20. Nothing smaller.
- Button: the bulletproof React Email `Button`, 48px tall, `#FFD23F` fill, 1px `#6E5300` border, `#15181C` text at 16px 600, radius 8 (square in Outlook desktop, which is fine), full width on mobile. One primary button per email.
- Images: never required to understand the email. The wordmark is live text with the pixel as a small image; every image has `alt` text.
- Every email: a preheader (one sentence that adds to the subject), a plain-text part (React Email's `render(..., { plainText: true })`), and, for commercial mail, the postal address, an unsubscribe link and the one-click unsubscribe header (plan 3.7).
- No animation, no GIFs, no tracking-pixel-only content, no countdowns.
- Test each new template in Apple Mail (macOS and iOS), Gmail (web, iOS, Android), Outlook for Windows and Outlook.com, in both themes, before it ships.

### 10.2 Templates

| Template | Used for | Layout |
|---|---|---|
| **Note** | Lead emails E1-E3 (plan 11.2), nudges including the missing-link email (plan 10.4, 11.4), invite asks | Looks like a personal note: the wordmark small at the top, 2-5 short paragraphs, an optional `mono` block of text to paste (the missing-link fix), one button, a founder's first name as the signature, the footer. No hero image. E1-E3 carry exactly one button: "Sign in with Twitch or YouTube", linking to `/join` with the signed lead token (T31). Nudges use "Open your dashboard" unless the template says otherwise |
| **Code** | Buyer sign-in codes | One line of context, the code in JetBrains Mono at 32px with 0.3em tracking on surface-2 (`#EFEDE8`), "It expires in 10 minutes. If you didn't ask for it, ignore this email." No button. (The YouTube channel code is shown on screen only, 7.3) |
| **Confirm** | Notify-me double opt-in (plan 9.5), bank-detail change confirmation (plan 7.4, P10), and security notices such as "your bank details changed" sent to the old address (plan 13) | One line saying what was asked for and by which address, the details in `mono` where they are codes or masked numbers (`•••• 4821`), one button when an action is needed ("Confirm"), and "If this wasn't you, ignore this email." (opt-in) or "If this wasn't you, reply to this email right away." (security). Links expire after 24 hours (default) |
| **Receipt** | Purchase receipt, refund confirmation | Game capsule (alt text = game name), an order table (game, list price, code discount, tax, total, all in mono, right-aligned), the order ID in mono, the withdrawal-consent line where it applies (plan 6.1), "Go to your library" button |
| **Numbers** | After-stream recap (plan 9.10), first sale cleared, payout sent, bank details needed | Headline figure in JetBrains Mono at 32px; a two-column table of figures; the payout bar as a table (a 100%-wide, 8px-tall row with one `#146640` cell for cleared, one `#1C56B0` cell for pending and one `#E5E3DD` cell for the rest, plus a text line that says the same thing, so it works with images and styles off); any link-fix text in a mono block; one button |
| **Launch** | The notify-me launch email (plan 9.5), playtest invites to eligible creators (T36) | Key art at 600px (with alt text), the game name, one paragraph, one button: "Get it with code MAYA" (the crediting streamer's link) in the launch email, "Get the playtest build" (the library) in a playtest invite. Leads still in the sequence get E3 as a Note, never this template (T31) |

Money states in email use the light-theme state colours, always with the state word.

---

## 11. Accessibility checklist

Target: WCAG 2.2 AA on every web surface; the overlay, badge and SDK screens follow the same intent.

**Perceivable**
- [ ] All text meets 4.5:1 and control boundaries, focus rings and meaningful graphics meet 3:1 (2.4). The automated contrast test passes (12.7).
- [ ] No information by colour alone: states have icons and words, links are underlined, the payout bar's pending part is striped, the audit diff has `+` and `−`.
- [ ] Pages reflow at 320 CSS px and zoom to 200% without loss; text spacing overrides (WCAG 1.4.12) don't clip anything.
- [ ] Images have meaningful `alt` text (key art: the game name and a few words; decorative images: `alt=""`).
- [ ] Trailers have captions and never autoplay. The horror page shows its content notice before the trailer.
- [ ] Both themes pass; forced-colours mode (Windows High Contrast) keeps focus rings, chip borders and button edges visible.

**Operable**
- [ ] Everything works with a keyboard alone, in a logical order, with a "Skip to content" link first.
- [ ] Focus is always visible (7.1) and never hidden behind sticky headers, the mobile Buy bar or toasts (WCAG 2.4.11).
- [ ] Targets are at least 24×24px everywhere and 44×44px on touch devices.
- [ ] Single-key shortcuts can be turned off and never fire inside inputs (WCAG 2.1.4).
- [ ] No time limit the user can't extend, except the 30-minute Stripe Checkout session, which runs on Stripe's page: when it expires, our page says so ("Checkout timed out. Nothing was charged. Start again.") and "Start again" reopens checkout with the sign-in and code kept.
- [ ] No content flashes more than three times a second. Nothing moves for more than 5 seconds without a way to stop it, except skeletons and loaders while loading.
- [ ] Reduced motion is honoured per 6.4.
- [ ] No action needs dragging; the position pickers also work with clicks and arrow keys.

**Understandable**
- [ ] `lang="en"` on every page; headings in order; one `h1` per page.
- [ ] Every field has a visible label; errors are announced, linked to their field, and explain how to fix them.
- [ ] Sign-in uses one-time codes and OAuth: no passwords to remember, paste allowed, no puzzles (WCAG 3.3.8). Turnstile runs invisibly.
- [ ] Help is in the same place on every page (WCAG 3.2.6). Information already given (email, code) is never asked for twice (WCAG 3.3.7).
- [ ] Destructive and money actions are confirmed and restate what will happen.

**Robust**
- [ ] Semantic HTML first; Radix primitives for dialogs, menus, tabs, tooltips and switches (correct roles and focus handling).
- [ ] Status messages (copied, saved, toasts) use `role="status"`; errors use `role="alert"`.
- [ ] Count-ups never announce intermediate values: the accessible text is the final value, the animated digits are `aria-hidden`.
- [ ] Masked values in streamer-safe mode are announced as "hidden".
- [ ] Tested with VoiceOver (macOS, iOS) and NVDA (Windows) on the checkout path, `/activate`, sign-up and the dashboard Home before each milestone ships.

**Stream and game surfaces**
- [ ] Overlay and badge text meets the worst-case contrast in 2.4. Overlay text is at least 24px at 1080p (the counter's uppercase label at least 18px); badge text is never smaller than size S in 8.4.
- [ ] SDK screens: 28px minimum text, 64px focus targets, full controller navigation, input-device glyphs.

---

## 12. Implementation notes

### 12.1 Package and token pipeline
- Add `packages/ui` to the monorepo (plan 3.5 has no UI package yet; Appendix B):
  - `tokens.ts`: the single source of truth (colours per theme, game accents, type, space, radii, motion).
  - `scripts/build-tokens.ts` generates three outputs: `tokens.css` (CSS custom properties, Appendix A), `tokens.email.ts` (resolved hex values for React Email inline styles) and `tokens.engine.json` (for the SDKs: colours as hex and 0-1 sRGB floats, sizes at the 1080p reference, durations in seconds, easings as cubic-bezier control points). A small script, not Style Dictionary: fewer dependencies.
  - `components/`: the React components in 7.2, with CSS Modules.
- CSS approach: **CSS Modules plus CSS custom properties**, no CSS-in-JS runtime. Styles work in Server Components with zero client JavaScript, and tokens are plain variables any file can read. (If a developer prefers Tailwind v4, map the tokens through `@theme` and remove Tailwind's default palette, so only tokens exist.)
- Breakpoints: define them once with `@custom-media --sp-md (min-width: 768px)` etc. through `postcss-preset-env`, since media queries can't read CSS variables.

### 12.2 Fonts
- Load both families with `next/font/google` (Familjen Grotesk weights 400-700 with italics; JetBrains Mono 400-600), subsets `latin` and `latin-ext` (for European names), `display: 'swap'`, exposed as `--font-familjen` and `--font-jetbrains`, which `--sp-font-sans` and `--sp-font-mono` reference. `next/font` downloads them at build time and serves them from our own domain, so no visitor request goes to Google. If the build machine cannot reach Google Fonts, use `next/font/local` with the same weights from the `@fontsource/familjen-grotesk` and `@fontsource/jetbrains-mono` packages instead; the output is the same.
- Both fonts are OFL, so the SDKs may bundle them in games (include the licence text).
- OG images with `next/og` (Satori) need TTF/OTF/WOFF files, not WOFF2: keep a TTF copy of each weight used in `packages/ui/fonts`.

### 12.3 Theme
- `<html data-theme="dark">` by default. The setting (Dark, Light, System) is stored in a cookie and read in the root layout on the server, which writes `data-theme="dark"`, `"light"` or `"system"`, so the right theme renders first with no flash. System needs no script: the token generator repeats the light block and the light per-game rules inside `@media (prefers-color-scheme: light)` for `[data-theme="system"]` (Appendix A).
- Game pages set `data-game="<slug>"` on their page wrapper; the token file maps it to `--sp-game` per theme.
- `color-mix()` (for chip fills and the wash) is supported in all current browsers; emails use the precomputed hex values.

### 12.4 Motion: CSS and the Web Animations API, no motion library
**Choice:** CSS transitions and keyframes for almost everything, the Web Animations API (`element.animate()`) for the few sequenced moments (milestone card, pixel burst, overlay alert queue), and one small in-house `useCountUp` hook (`requestAnimationFrame`, about 30 lines) for numbers.

**Why:**
1. Almost every animation in 6.2 is a state change (hover, press, copied, open) that CSS handles in Server Components with no client JavaScript.
2. The overlay runs in OBS's Chromium browser source next to a running game. It must be tiny and idle when nothing happens. A React plus animation-library bundle there is pure cost.
3. Reduced motion becomes one switch: the `--sp-move-*` tokens go to `0px` and the `*-scale` tokens to `1` under `prefers-reduced-motion` or `data-motion="reduce"`, and the few JS animations call the same `reducedMotion()` helper (6.4).
4. The same durations and easings must run in Unity, Unreal and Godot. Plain numbers and cubic-beziers port to engine tweens; a JS spring library's physics would not.
5. A library such as Motion adds tens of kilobytes and pushes components to the client. Reconsider only if a later feature needs shared-element layout animations; nothing in v1 does.

Rules: movement and fades animate only `transform` and `opacity` (colour transitions per 6.3); no `transition: all`; `will-change` only during an animation; respect `document.visibilityState` (no count-ups in a background tab).

### 12.5 Components and libraries
- **Radix Primitives** (unstyled) for Dialog, DropdownMenu, Popover, Tabs, Tooltip, Switch and Toast: correct focus and ARIA handling without visual opinions.
- **cmdk** for the console command palette.
- **lucide-react** for icons, behind one `<Icon>` wrapper that enforces size and stroke (5.5).
- **next/image** for key art; **next/og** for OG images per game and per `/c` page (Natt background, capsule, the code in JetBrains Mono).
- Money and dates through one `format.ts` in `packages/ui` (4.3), fed by integer cents.
- Streamer-safe masking in one `<Money>` component, which reads the mode from context and never renders the real value while masked.

### 12.6 Overlay and engine
- The overlay at `/o` is a separate, framework-free TypeScript bundle (target: under 15 KB of gzipped JavaScript), with its CSS inlined and two subset WOFF2 fonts. It implements the polling in plan 9.7 and the alert queue in 6.2, and reads its layout settings (positions, counter type, Calm alerts) from the ticket response.
- SDKs build the badge and screens natively (uGUI or UI Toolkit in Unity, UMG in Unreal, Control nodes in Godot) from `tokens.engine.json`, and pass a visual check against reference screenshots from the Unity sample project.

### 12.7 Guardrails in CI
- **Contrast test:** a Vitest test loads `tokens.ts` and asserts every pair in 2.4 and 3.5 (≥4.5:1 for text, ≥3:1 for boundaries), the chip fills, the game washes, plus the overlay and badge worst cases, compositing translucent layers as in 2.4. A token change that breaks AA fails the build.
- **Copy test:** a test reads every UI string, email template and chat template and fails if any contains "30% of the price", "of every sale", "downline", "upline", "earn up to", "passive income" or "guaranteed", or if any sentence that contains a percentage and the word "sale" or "sales" lacks "after sales tax and card fees".
- **Lint:** stylelint forbids raw colour values (hex, `rgb()`, `hsl()`, named colours) outside `packages/ui/tokens*`, forbids `transition: all`, and forbids transitions or animations on any property other than `transform`, `opacity`, `color`, `background-color` and `border-color`.
- **Visual check:** a hidden `/dev/design` route (not built in production) renders every component in every state, in both themes and both motion modes. Playwright screenshots of it are reviewed when tokens change.
- **Performance:** game pages reach Largest Contentful Paint under 2.5s on a mid-range phone over 4G; two font families and at most four font files per page.

---

## Appendix A. Token file

`packages/ui/tokens.css`, generated from `tokens.ts`. Do not edit by hand.

```css
:root,
[data-theme="dark"] {
  color-scheme: dark;

  /* Neutrals */
  --sp-bg: #0E1013;              /* Natt */
  --sp-surface-1: #15181C;       /* Granit */
  --sp-surface-2: #1C2025;       /* Skiffer */
  --sp-surface-3: #252A30;       /* Berg */
  --sp-border: #2B3138;          /* Is */
  --sp-border-strong: #6E7782;   /* Gråsten */
  --sp-text: #EEF0F2;            /* Snö */
  --sp-text-2: #A9B0B9;          /* Dimma */
  --sp-text-3: #8B939D;          /* Sten */
  --sp-text-disabled: #5B626B;

  /* Accent: Midnattssol */
  --sp-accent: #FFD23F;
  --sp-accent-hover: #FFDE70;
  --sp-accent-press: #F2C21F;
  --sp-on-accent: #0E1013;
  --sp-accent-edge: #FFD23F;
  --sp-link: #FFD23F;
  --sp-focus: #FFD23F;

  /* Semantic */
  --sp-info: #6FA8FF;            /* Fjord */
  --sp-success: #4CC38A;         /* Gran */
  --sp-warning: #FF9A57;         /* Rönnbär */
  --sp-danger: #FF6E6E;          /* Lingon */
  --sp-danger-fill: #FF6E6E;
  --sp-on-danger: #0E1013;
  --sp-live: #FF6E6E;

  /* Money states */
  --sp-money-pending: #6FA8FF;
  --sp-money-reserved: #A9B0B9;
  --sp-money-held: #FF9A57;
  --sp-money-cleared: #4CC38A;
  --sp-money-in-payout: #4CC38A;
  --sp-money-paid: #EEF0F2;
  --sp-on-money-paid: #0E1013;
  --sp-money-reversed: #FF6E6E;
  --sp-chip-tint: 14%;

  /* Layers */
  --sp-scrim: rgb(0 0 0 / 0.64);
  --sp-shadow-float: 0 8px 24px rgb(0 0 0 / 0.40);
  --sp-overlay-panel: rgb(14 16 19 / 0.92);
  --sp-overlay-border: rgb(238 240 242 / 0.12);
}

[data-theme="light"] {
  color-scheme: light;

  --sp-bg: #F6F5F2;              /* Kalk */
  --sp-surface-1: #FFFFFF;       /* Papper */
  --sp-surface-2: #EFEDE8;       /* Lin */
  --sp-surface-3: #E5E3DD;       /* Sand */
  --sp-border: #DAD7D0;          /* Grus */
  --sp-border-strong: #787C82;   /* Gråsten */
  --sp-text: #15181C;            /* Bläck */
  --sp-text-2: #454B53;          /* Grafit */
  --sp-text-3: #5A6068;          /* Sten */
  --sp-text-disabled: #9A9EA4;

  --sp-accent: #FFD23F;
  --sp-accent-hover: #FFDE70;
  --sp-accent-press: #F2C21F;
  --sp-on-accent: #15181C;
  --sp-accent-edge: #6E5300;
  --sp-link: #6E5300;
  --sp-focus: #15181C;

  --sp-info: #1C56B0;
  --sp-success: #146640;
  --sp-warning: #934205;
  --sp-danger: #B02828;
  --sp-danger-fill: #B02828;
  --sp-on-danger: #FFFFFF;
  --sp-live: #B02828;

  --sp-money-pending: #1C56B0;
  --sp-money-reserved: #454B53;
  --sp-money-held: #934205;
  --sp-money-cleared: #146640;
  --sp-money-in-payout: #146640;
  --sp-money-paid: #15181C;
  --sp-on-money-paid: #FFFFFF;
  --sp-money-reversed: #B02828;

  --sp-scrim: rgb(21 24 28 / 0.40);
  --sp-shadow-float: 0 8px 24px rgb(21 24 28 / 0.12);
}

/* Per-game accent (3.5). data-game sits on the page wrapper, data-theme on <html>. */
[data-game="horror"] { --sp-game: #7FE0C4; }  /* Irrbloss */
[data-game="cozy"]   { --sp-game: #FFAA70; }  /* Hjortron */
[data-game="szr"]    { --sp-game: #5CC6FF; }  /* Blixt */
[data-theme="light"] [data-game="horror"] { --sp-game: #0C6B58; }
[data-theme="light"] [data-game="cozy"]   { --sp-game: #904400; }
[data-theme="light"] [data-game="szr"]    { --sp-game: #075F92; }

/* System theme (12.3): the generator emits the whole [data-theme="light"] block above,
   and the three light per-game rules, a second time inside
   @media (prefers-color-scheme: light) with [data-theme="system"] as the selector,
   e.g. [data-theme="system"] [data-game="horror"] { --sp-game: #0C6B58; } */

:root {
  /* Type (next/font sets --font-familjen and --font-jetbrains) */
  --sp-font-sans: var(--font-familjen), ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --sp-font-mono: var(--font-jetbrains), ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;

  /* Space */
  --sp-space-4: 4px;
  --sp-space-8: 8px;
  --sp-space-12: 12px;
  --sp-space-16: 16px;
  --sp-space-24: 24px;
  --sp-space-32: 32px;
  --sp-space-48: 48px;
  --sp-space-64: 64px;
  --sp-space-96: 96px;
  --sp-space-128: 128px;

  /* Shape */
  --sp-radius-sm: 4px;
  --sp-radius-md: 8px;
  --sp-radius-lg: 12px;
  --sp-radius-pill: 999px;
  --sp-control-sm: 32px;
  --sp-control-md: 40px;
  --sp-control-lg: 48px;

  /* Layers */
  --sp-z-sticky: 10;
  --sp-z-menu: 20;
  --sp-z-toast: 40;
  --sp-z-dialog: 50;

  /* Motion */
  --sp-dur-xs: 80ms;
  --sp-dur-s: 160ms;
  --sp-dur-m: 240ms;
  --sp-dur-l: 400ms;
  --sp-dur-xl: 800ms;
  --sp-dur-shimmer: 1400ms;
  --sp-hold-copied: 1500ms;
  --sp-hold-toast: 5000ms;
  --sp-hold-milestone: 6000ms;
  --sp-hold-alert: 6000ms;
  --sp-ease-standard: cubic-bezier(0.2, 0, 0, 1);
  --sp-ease-out: cubic-bezier(0.16, 1, 0.3, 1);
  --sp-ease-in: cubic-bezier(0.7, 0, 0.84, 0);
  --sp-ease-snap: cubic-bezier(0.34, 1.56, 0.64, 1);
  --sp-move-2: 2px;
  --sp-move-4: 4px;
  --sp-move-8: 8px;
  --sp-move-12: 12px;
  --sp-move-24: 24px;
  --sp-press-scale: 0.97;
  --sp-enter-scale: 0.98;
  --sp-milestone-scale: 0.96;
  --sp-check-scale: 0.6;

  /* Focus ring */
  --sp-ring: 0 0 0 2px var(--sp-bg), 0 0 0 4px var(--sp-focus);
}

/* Reduced motion: data-motion is "system" (follow the OS), "reduce" or "full" (6.4). */
@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion="full"]) {
    --sp-move-2: 0px;
    --sp-move-4: 0px;
    --sp-move-8: 0px;
    --sp-move-12: 0px;
    --sp-move-24: 0px;
    --sp-press-scale: 1;
    --sp-enter-scale: 1;
    --sp-milestone-scale: 1;
    --sp-check-scale: 1;
  }
}
:root[data-motion="reduce"] {
  --sp-move-2: 0px;
  --sp-move-4: 0px;
  --sp-move-8: 0px;
  --sp-move-12: 0px;
  --sp-move-24: 0px;
  --sp-press-scale: 1;
  --sp-enter-scale: 1;
  --sp-milestone-scale: 1;
  --sp-check-scale: 1;
}

::selection { background: var(--sp-accent); color: var(--sp-on-accent); }

:focus-visible {
  outline: 2px solid transparent; /* shows in forced-colours mode */
  box-shadow: var(--sp-ring);
}
```

The type scale is shipped as classes in `packages/ui/typography.css` (`.t-display-xl` to `.t-mono-sm`) with the values in 4.2; mobile sizes switch at `--sp-md`.

---

## Appendix B. Changes this brief proposes to the build plan

These are design defaults. Each touches something the plan specifies, so the owners or the plan's maintainers should confirm them.

1. **New package `packages/ui`** (tokens, components, fonts, format helpers) in the repository layout of plan 3.5, with `tokens.email.ts` used by `packages/emails` and `tokens.engine.json` used by `sdks/*`.
2. **Badge opacity floor of 80%** (plan 9.6 lists opacity as a setting without limits). Below 80%, secondary text fails 4.5:1 over bright gameplay (2.4).
3. **Overlay settings** beyond plan 9.7: alert and counter positions, and a "Calm alerts" switch. The overlay stays silent in v1.
4. **Streamer-safe mode** in the dashboard, on automatically while live (8.1). Plan 9.4 does not mention it.
5. **`!earn` disclosure wording.** Plan 9.8 says every chat reply says "<streamer> earns a commission". For `!earn` this brief uses "earns a referral share, paid by us", which describes the referral accurately, and the locked `!earn` reply (a plain sign-up link with no referral code) carries no disclosure, because no one earns from it. A shorter `!earn` form keeps long names under 200 characters (8.5). The lawyer's review (T52) should confirm.
6. **Activation user-code alphabet.** Recommend the consonant-only alphabet RFC 8628 suggests (for example `BCDFGHJKLMNPQRSTVWXZ`), so codes have no `0`/`O` or `1`/`I` and can't spell words. Plan 8.2 fixes the length (8) but not the alphabet.
7. **Passkey re-check** before approving a payout batch or marking it paid in the console (8.2).
8. **UI copy in US English** (9.1); the plan and the docs stay as written.
9. **Game teams deliver key art** to the sizes in 3.6. Plan M1a already lists "working game names and key art" as a dependency.
