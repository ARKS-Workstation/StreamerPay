# Cookies and device IDs: what the build does

This note tells whoever builds a task which cookies the site may set and what a device ID may be used for. The texts readers see are `content/legal/cookies.md` and `content/legal/privacy.md`. Where this note differs from the build plan, it follows a recommendation that the owners and their lawyer still have to confirm (task M1a.44).

## The rule

A visitor who only looks around gets one cookie at most: the code from the link they came through. Everything else waits until they sign in, change a setting, use a form or start a checkout. That is why the site opens without a consent banner.

## Cookies the site sets

| Cookie                      | Who gets it, and when                         | How long         | What it holds                                                   |
| --------------------------- | --------------------------------------------- | ---------------- | --------------------------------------------------------------- |
| `__Host-sp_code`            | Anyone who opens a link with a code           | Browser session  | The code, where it came from and the link's tag                 |
| `__Host-sp_device`          | A creator who opens the dashboard; a checkout | 90 days, fixed   | A random number. We store only its hash. Scripts cannot read it |
| `tz`                        | People who are signed in                      | 1 year           | The browser's time zone                                         |
| Theme and motion            | Whoever changes the setting                   | 1 year           | The choice                                                      |
| Sign-in and session cookies | Whoever signs in                              | See `@sp/config` | A random token, stored with us as a hash                        |

## Choices

"Default" is what the build does until someone decides otherwise. "Plan" marks the ones that differ from `docs/build-plan.md`.

| No. | Default                                                                                                                                                                                 | Plan            | Task                   | State                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ---------------------- | --------------------- |
| R1  | A visit through a link stores the code, tag, game, minute, a keyed hash of the IP address and the browser family, and no device ID. `DEVICE_ID_ON_VISITS` in `@sp/config` turns it on   | 10.3, 10.6, P18 | M1a.30, M1b.29, M1b.30 | Built for visits      |
| R2  | The device cookie is set when a creator opens the dashboard and when a checkout starts, for 90 days, without extending it. An order keeps only the hash                                 | 13              | M1a.33, M2.1, M2.9     | Built                 |
| R3  | The code cookie ends with the browser session and holds nothing that identifies a person                                                                                                | As planned      | M1a.29b                | Built                 |
| R4  | The time-zone cookie is written only for people who are signed in                                                                                                                       | Design 4.3      | M1a.37                 | Built                 |
| R5  | The amounts a creator last saw are kept with the account on our servers, not in the browser                                                                                             | As planned      | M2.21a                 | Built                 |
| R6  | The theme and motion settings say "Saved in a cookie for 1 year"                                                                                                                        | Not in the plan | M1a.37                 | Built                 |
| R7  | Cloudflare's bot check loads when someone first uses the email field, not with the page                                                                                                 | Not in the plan | M1a.31, M2.1           | Built                 |
| R8  | Twitch's player loads after a press on "Play stream", like the trailers                                                                                                                 | 9.9             | M1b.42                 | Built                 |
| R9  | After a crash the game asks before it sends the log                                                                                                                                     | 8.2, 8.6        | M3a.19, M3a.33, M2.28  | To build in the games |
| R10 | Only creator copies send chapters                                                                                                                                                       | 8.2             | M3a.18, M3a.32         | To build in the games |
| R11 | A browser test opens the home, game and creator pages as a new visitor and fails if any cookie other than the code cookie appears                                                       | Not in the plan | M1a.38                 | Built                 |
| R12 | No consent banner                                                                                                                                                                       | Not in the plan | None                   | Holds                 |
| R13 | The single minutes of a play session are deleted 13 months after the session; the total playtime stays                                                                                  | Not in the plan | M2.41                  | Built                 |
| R14 | A test fails if the code sets a cookie that the notice does not list or for another time than it says, or if a page uses the browser's storage for more than the question in clause 4.1 | Not in the plan | M2.21a                 | Built                 |

If the owners or the lawyer decide against R1, set `DEVICE_ID_ON_VISITS` to `true` and change the two texts first: they say today that a visit stores no device ID.
