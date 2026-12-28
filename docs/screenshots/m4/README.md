# Milestone M4: the design review of the live tools

What M4 brought to a screen, against design 8.3 (the overlay), the rows of design 7.2 and the checklist in design 11 (task M4.17). The pictures beside this file are compressed copies of what the picture checks take, from December 28, 2026: the wide ones at half size. The checks' own pictures move on with the pages; these stay as M4 had them. A pink patch hides a date.

## How each surface was checked

**The overlay** has browser tests of its own (`pnpm --filter @sp/api test:ui`). They open the page that OBS opens, on an api and a database, at 1920x1080 and at 1280x720, over a painted bright and a painted dark game: there are no captures of the games yet (M1a.40).

**The pages** go through the same checklist as in M1a (`apps/web/e2e/checklist.e2e.ts`, `docs/screenshots/m1a/README.md`), on a computer in the dark theme and on a phone in the light one: contrast and names, headings, focus, 320px, text spacing, touch targets of 44px, high contrast, movement.

**By eye,** at 320, 375, 768 and 1440px, dark and light, with a short code and with the longest, and in the states that the list of pages does not have: each choice in the two cards, pointed at, pressed and focused, with the address on show, in streamer-safe mode, while a founder has alerts paused, the dialog, the toasts, and a recap without a sale.

**The emails** have their own checks (`apps/web/e2e/emails.e2e.ts`), and were looked at from 320 to 600px.

## The overlay against design 8.3

| Design 8.3               | Result                                                                                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transparent background   | Pass. A test takes the page's picture without a ground: it is empty where there is nothing to say.                                                             |
| One source, full canvas  | Pass. Everything is as large in the picture at 720p as at 1080p. Only the 1px border cannot get thinner.                                                       |
| Safe placement           | Pass, measured: 48px from the edges, off the middle 60%, the alert within 600x140 and the counter within 280x112, also with the longest name, code and number. |
| Alert anatomy            | Pass. A long name takes two lines, and never three. Before launch the code stands on the second line, as it does after launch, and not behind a dot.           |
| Alert queue              | Pass. One at a time; its number rises and prolongs it once; three wait at most (`overlay-alerts.e2e.ts`, `queue.test.ts`).                                     |
| Counter anatomy          | Pass. A streamer can also have none.                                                                                                                           |
| Never money or a buyer   | Pass. The answer has no field for either (AT-37).                                                                                                              |
| Test alerts              | Pass. "TEST" at the top right.                                                                                                                                 |
| Legibility over gameplay | Pass. Text only on the 92% panel, at 30, 24 and 28px, the number at 40px, the two capital labels at 18px. No shadow, no blur, no `text-3`.                     |
| Silent                   | Pass.                                                                                                                                                          |
| Calm alerts              | Pass. Fades only, and digits that change without rolling.                                                                                                      |
| Light on CPU             | Pass. 3 KB of script, two fonts, nothing that moves or changes while there is no news.                                                                         |

| State                                                           | Pictures                                                                                                                                                                          |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A sale                                                          | 1080p [bright](overlay-sale-1080p-bright.webp) [dark](overlay-sale-1080p-dark.webp), 720p [bright](overlay-sale-720p-bright.webp) [dark](overlay-sale-720p-dark.webp)             |
| The longest name, code and number there can be, as a test alert | 1080p [bright](overlay-longest-1080p-bright.webp) [dark](overlay-longest-1080p-dark.webp), 720p [bright](overlay-longest-720p-bright.webp) [dark](overlay-longest-720p-dark.webp) |
| A launch sign-up, before a game is sold                         | 1080p [bright](overlay-launch-1080p-bright.webp) [dark](overlay-launch-1080p-dark.webp), 720p [bright](overlay-launch-720p-bright.webp) [dark](overlay-launch-720p-dark.webp)     |

## What the review changed

**Nothing moves when it should not (6.3).**

- **A copy button keeps its width.** "Copied" is wider than "Copy", so every press pushed the text beside it, and could wrap it anew.
- **The counter's select keeps its width.** It was as wide as the line under it, another one for each choice.
- **The overlay's address stays in line in streamer-safe mode,** which is when a streamer has the page on screen. The line that says why it is hidden had pushed the row apart. So had the line that says that alerts are paused.

**What was cut or had no room.**

- **The overlay's address on a phone** was cut to a few dots beside its two buttons. It has a line of its own now.
- **"100%" of the badge's background** stood alone on a second line at 320 and 768px. Size and background are as wide as their column now, each choice an equal part.
- **The link of the Twitch panel** is there in full, as the text under it is. The longest code had lost its first letters.

**The badge.**

- **Up close.** In the 16:9 picture it is as small as on a stream seen in a corner of the screen, so nobody could judge its size or its background. The card now also shows it large, half over a dark and half over a brighter ground.
- **The key is a keycap,** and while the badge is off the card says so.

**The recap** has no line about a payout before a streamer's first sale. It spoke of a bar that is not on the card.

**Type, spacing and alignment.**

- **Lines of 72 characters at most (4.3)** on the dashboard and the metrics pages. They had up to 138.
- **The page's margin is 32px from 768px on (5.2),** as the header's was already.
- **The parts of a kit stand 32px apart (5.1),** and the panel's two fields are named as Twitch names them, "Image links to" and "Description".
- **The kit's pictures lie on a lighter ground.** The panel and the code card are as dark as the page, and had no edge.
- **Commands are in mono (4.1),** and so is the number in "your average".
- **A toast's title is an `h4` (4.2),** in one line with its icon and its button.
- **A table's rows are 40px, and 32px in the console (7.2).** They were 49 and 41.
- **The tiles of the metrics page are equally wide.** One alone was as wide as the page.
- **The line under the current tab** shows on a light page too, as every other mark of what is current: it was yellow on white.
- **The icons on the dashboard's cards have thin lines (5.5),** and on a phone they stand at the first line of a long text.
- **"Live now"** has the radius of a card, and lifts under the pointer (5.3, 6.2).

**States and motion (6.2, 7.1).**

- **The check snaps in** wherever something is copied. Only the code chip did that.
- **Choices beside each other** answer to the pointer and to a press, and so do the places in the picture, whose colours fade.

## The surfaces

"Pass" means the whole checklist above, on both screens.

### The Tools page and the kit

Design 7.2: "Tool cards", "Position picker", "Perks card"; design 7.3: "Kit assets"; design 8.4 for the badge.

| Page                            | Address                         | Checklist | Against the design                                                                                                                                                                                          | Pictures                                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard-tools`               | `/dashboard/tools`              | Pass      | As the design. The overlay's address is masked and not in the page. The places in the picture are radio buttons, which is what a choice of one among five is to a screen reader; arrows move them as drawn. | 1440 [dark](dashboard-tools-1440-dark.webp) [light](dashboard-tools-1440-light.webp), 375 [dark](dashboard-tools-375-dark.webp) [light](dashboard-tools-375-light.webp)                                                         |
| `dashboard-tools-perks`         | the same, a proven seller       | Pass      | Two switches, each with one line.                                                                                                                                                                           | 1440 [dark](dashboard-tools-perks-1440-dark.webp) [light](dashboard-tools-perks-1440-light.webp), 375 [dark](dashboard-tools-perks-375-dark.webp) [light](dashboard-tools-perks-375-light.webp)                                 |
| `dashboard-tools-perks-limited` | the same, without the full tier | Pass      | "Live now" stays off, with the reason.                                                                                                                                                                      | 1440 [dark](dashboard-tools-perks-limited-1440-dark.webp) [light](dashboard-tools-perks-limited-1440-light.webp), 375 [dark](dashboard-tools-perks-limited-375-dark.webp) [light](dashboard-tools-perks-limited-375-light.webp) |

| The kit's pictures | Size    | Against the design                                                                                                                                                    | Pictures                                                                                 |
| ------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Twitch panel       | 320x400 | Pass, with test art. It also says who earns, as the Creator Terms ask wherever the code stands (19.3). Without a capsule it has a wash in the game's colour (M1a.40). | [with art](kit-panel.webp), [the longest code and title, no art](kit-panel-longest.webp) |
| Code card          | 900x240 | Pass. Transparent around a panel of 92%. The same line under the code.                                                                                                | [a short code](kit-card.webp), [the longest code](kit-card-longest.webp)                 |

### The recap

Design 7.2: "Recap card"; design 10.2: "Numbers".

| Page                      | Address              | Checklist | Against the design                                                                          | Pictures                                                                                                                                                                                                |
| ------------------------- | -------------------- | --------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard-recap`         | `/dashboard`         | Pass      | As the design: sales and money with the average under each, and the line of the payout bar. | 1440 [dark](dashboard-recap-1440-dark.webp) [light](dashboard-recap-1440-light.webp), 375 [dark](dashboard-recap-375-dark.webp) [light](dashboard-recap-375-light.webp)                                 |
| `dashboard-content-recap` | `/dashboard/content` | Pass      | The same figures on the row of its stream, in one line each where there is room.            | 1440 [dark](dashboard-content-recap-1440-dark.webp) [light](dashboard-content-recap-1440-light.webp), 375 [dark](dashboard-content-recap-375-dark.webp) [light](dashboard-content-recap-375-light.webp) |

| Email           | Against the design                                                                                                                                              | Pictures                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `recap`         | Pass. The headline figure, the table, the payout bar with the same in words, one button. The bar keeps its light colours in dark mode, as design 10.2 has them. | 600 [dark](email-recap-600-dark.webp) [light](email-recap-600-light.webp), 375 [dark](email-recap-375-dark.webp) [light](email-recap-375-light.webp)                                 |
| `recap-nothing` | Pass. "No sales from this one yet", and the text for a link that is missing.                                                                                    | 600 [dark](email-recap-nothing-600-dark.webp) [light](email-recap-nothing-600-light.webp), 375 [dark](email-recap-nothing-375-dark.webp) [light](email-recap-nothing-375-light.webp) |
| `recap-several` | Pass. Two on one day in one email, the one with sales first.                                                                                                    | 600 [dark](email-recap-several-600-dark.webp) [light](email-recap-several-600-light.webp), 375 [dark](email-recap-several-375-dark.webp) [light](email-recap-several-375-light.webp) |

### Home, the store and the console

Design 7.2: "Optional-call card", "Metrics"; design 7.3: "Game page".

| Page                         | Address                       | Checklist | Against the design                                                                                                            | Pictures                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard-call-offer`       | `/dashboard`                  | Pass      | A secondary button and a way to close it. It says that the call is optional.                                                  | 1440 [dark](dashboard-call-offer-1440-dark.webp) [light](dashboard-call-offer-1440-light.webp), 375 [dark](dashboard-call-offer-375-dark.webp) [light](dashboard-call-offer-375-light.webp)                         |
| `game-live`                  | `/games/<slug>`               | Pass      | Picture or letter, name, "LIVE" in words and a dot, and where. A long name is cut with an ellipsis.                           | 1440 [dark](game-live-1440-dark.webp) [light](game-live-1440-light.webp), 375 [dark](game-live-375-dark.webp) [light](game-live-375-light.webp)                                                                     |
| `console-metrics`            | `/console/metrics`            | Pass      | Tiles over plain tables, "open" while a window has not closed. On a phone a table wider than the screen scrolls in its frame. | 1440 [dark](console-metrics-1440-dark.webp) [light](console-metrics-1440-light.webp), 375 [dark](console-metrics-375-dark.webp) [light](console-metrics-375-light.webp)                                             |
| `console-metrics-activation` | `/console/metrics/activation` | Pass      | The same, with the median days.                                                                                               | 1440 [dark](console-metrics-activation-1440-dark.webp) [light](console-metrics-activation-1440-light.webp), 375 [dark](console-metrics-activation-375-dark.webp) [light](console-metrics-activation-375-light.webp) |
| `console-metrics-invites`    | `/console/metrics/invites`    | Pass      | The same, and nobody by name.                                                                                                 | 1440 [dark](console-metrics-invites-1440-dark.webp) [light](console-metrics-invites-1440-light.webp), 375 [dark](console-metrics-invites-375-dark.webp) [light](console-metrics-invites-375-light.webp)             |

## Still open

- **Over the games themselves,** once there are captures of them (M1a.40).
- **With VoiceOver and NVDA,** which needs a person and those devices (M2.40).
