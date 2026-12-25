# SDK integration checklist

For the team that puts the StreamerPay SDK into its game (plan 8.1, 8.6). The SDK activates the game, keeps its licence, counts playtime, finds updates, reports crashes and shows the badge. This list is what the game itself has to do for that, and how you see that it works.

Copy the list for your game, and go through it once for each system you ship on. Tick a step when its check passes. A game goes on sale only when every step is ticked (`docs/PROGRESS.md`, LG.10).

- The sample project that comes with the SDK shows every call that is named here.
- Sizes are for a screen of 1920×1080, and grow and shrink with it (`docs/design.md` 8.4).
- "Scenario" names a scenario of the conformance suite that tests the same in the SDK.

## The test server

You need no account and no internet for most checks. The test server plays our side on your computer: one player, with one licence for one game. Start it in this repository, after `pnpm install`:

```bash
pnpm conformance mock
```

Tell it what happens next with `curl`. On Windows, do this in Git Bash.

```bash
curl http://127.0.0.1:4010/mock -d '{"do": "look"}'
```

Every answer says what the server has seen so far: `played_minutes`, `chapters`, `crashes` and all `requests`, the newest at the end. The checks below give only the part in braces.

- `{"do": "reset"}` starts over, with somebody who bought the game. `{"do": "reset", "kind": "creator"}` does so with a creator copy. Each time, also delete what the game has stored: its licence is from before.
- `{"do": "mend"}` ends whatever `break` has broken.

## The settings of a build

|             | Development build                                             | Release build                                       |
| ----------- | ------------------------------------------------------------- | --------------------------------------------------- |
| API address | `http://127.0.0.1:4010`                                       | The live address, from the founders. It is `https`. |
| Game ID     | `horror`, whatever your game is: the test server has no other | `horror`, `cozy` or `szr`                           |
| Issuer      | `streamerpay-test`                                            | `streamerpay`, or `streamerpay-staging` for staging |
| Public keys | The four TEST keys for `current` and `next`, below            | Those in `packages/config/signing-keys.json`        |
| Channel     | `stable`                                                      | `stable`, or `playtest` for a playtest build        |
| Version     | The version of this build, such as `1.3.0`                    | The same one that goes to `release-cli`             |

A playtest build goes on with `stable` by itself once its playtest is over. So the first release on `stable` has to have a higher version than every playtest build. Scenario `left-channel`.

The TEST keys are in `sdks/conformance/vectors/TEST-keys.json`. Take only the `public_pem`, or the `n` and `e` of the `jwk`, of `TEST-licence-current`, `TEST-licence-next`, `TEST-release-current` and `TEST-release-next`.

## 1. Install

- [ ] **Put the SDK into the project:** the package in `sdks/unity`, the plugin in `sdks/unreal` or the addon in `sdks/godot`. Write down which commit it is from.
  - Check: its sample project runs in the engine version that your game uses.
- [ ] **Start it once, when the game starts.** It lives until the game quits, through every change of scene.
  - Check: activate the game (step 3) and play for five minutes, with a few changes of scene. `{"do": "look"}` shows one `startSession`, and then one `sendHeartbeat` a minute.
- [ ] **Fill in the settings** for both builds, as in the table above.
  - Check: the `startSession` request has the version of your build.
- [ ] **Allow plain HTTP in development builds only.** The test server has no HTTPS, and some engines refuse that (Unity: "Allow downloads over HTTP", "Allowed in development builds").
  - Check: a release build with the development settings does not reach the test server.

## 2. Keys

- [ ] **Build in four public keys:** the current and the next one, for licences and for releases. The next ones are what makes it possible to change a key later (`docs/key-ceremony.md`).
  - Check: the settings of the release build have the four IDs that `packages/config/signing-keys.json` calls `current` and `next`. None begins with `TEST-`.
- [ ] **Keep private keys out of the project.** A game never needs one.
  - Check: no file of the project contains `PRIVATE KEY`, and no `jwk` has a `d` in it.
- [ ] **Keep the signature check in the build.** Engines leave out code that seems unused. In Unity, keep the SDK's `link.xml`.
  - Check: a build with the code stripping and the scripting backend of your release can be activated (step 3) and shows an update (step 5).

## 3. Activation

- [ ] **Ask for it before the main menu**, and only when the game has no licence.
  - Check: a new install shows a code. Approve it with `{"do": "approve", "user_code": "WDJBMJHT"}`, with your code and without the hyphen. The game goes on within ten seconds. Start it again: it asks for nothing.
- [ ] **Leave the screen as the SDK draws it:** the code at 64 px in two groups of four, the address, and "Sign in on your phone or computer and type this code." If you add a QR code, it holds the address and never the code.
  - Check: at 1280×720, 1920×1080 and 3840×2160, nothing is cut off, and you can read the code from three metres away.
- [ ] **Let a controller do it.** While a screen of the SDK is open, the game's own menus do not react.
  - Check: unplug mouse and keyboard, and activate a new install. Then do it with the keyboard alone.
- [ ] **Try the way that ends in a no.**
  - Check: a new install, then `{"do": "turn_down", "user_code": "WDJBMJHT"}` with your code. The game says so and offers a new code. Scenario `activation-ends`.
- [ ] **Let people play without a connection.**
  - Check: quit, turn off the network and start the game: you can play. Quit, set the date of the computer 29 days ahead and start again: you can play, and the game asks you to go online once. Scenario `offline-token`.

- [ ] **Say it when the licence is over, and let the player finish.** After a refund, or when somebody has removed the device, the session that is running is the last one: the next start asks for an activation. Say so in a menu, such as "This copy has ended. You can play until you quit."
  - Check: play, and send `{"do": "end_licence"}`. Within a few minutes the menu says it, and you can play on. Quit and start again: the game asks for an activation. Then send `{"do": "restore_licence"}` and start it once more: you can play. Scenario `licence-ends`.

## 4. Licence agreement

- [ ] **Show it before the code**, and let the player accept it. If you build the text into the game, take it from the address in `eula.url`, word for word.
  - Check: a new install shows the agreement first, and no code until you accept. In `requests`, `exchangeDeviceCode` has the version you accepted.
- [ ] **Show a new version of it when there is one.**
  - Check: send `{"do": "change_eula", "version": "2.0.0"}` and activate a new install: the request has `2.0.0`.

## 5. Updates

- [ ] **Show the prompt in a menu, never during play.** This holds for "go online once" too.
  - Check: send `{"do": "publish", "version": "99.0.0", "manifest_seq": 2, "notes": "The door in chapter 3 opens again."}` and start the game. The menu says "Update ready: v99.0.0" with the notes. "Later" lets you play, and "Download" opens your browser.
- [ ] **Do not let anybody play a version that is no longer supported.**
  - Check: send `{"do": "publish", "version": "99.0.1", "manifest_seq": 3, "required": true}` and start the game. It says "This version is no longer supported. Download v99.0.1 to keep playing." and you cannot play.
- [ ] **Go on as before when something about an update fails.**
  - Check: `{"do": "reset"}`, activate, then send `{"do": "break", "kind": "down", "on": ["getManifest", "createDownload"]}`. The game starts as always. Scenarios `tampered-manifest` and `older-manifest`.
- [ ] **Keep saved games outside the folder of the game**, so that an update never touches them.
  - Check: save, install the next build over this one, and load.

## 6. Playtime

- [ ] **Start a session when the activated game shows its main menu, and end it when the player quits.** Menus and pauses count (Refund Policy 4.2), so do not stop it for them.
  - Check: spend three minutes in menus and two in a pause. `played_minutes` goes up by four or five.
- [ ] **Tell the SDK about every way out:** your own "Quit", the window's close button, Alt+F4, Cmd+Q. Otherwise the next start takes it for a crash.
  - Check: leave the game in each of these ways. Each time, `requests` has one more `endSession`, and the next start does not ask about a crash.
- [ ] **Never wait for our servers.**
  - Check: send `{"do": "break", "kind": "hold"}`, which leaves every request without an answer, and start the game. The menu is there as fast as before, and you can play. Then `{"do": "mend"}`. Scenario `outage`.
- [ ] **Keep what cannot be sent.**
  - Check: send `{"do": "break", "kind": "unreachable"}`, play for five minutes, then `{"do": "mend"}` and wait for five more. `played_minutes` has them all. Scenario `offline-batch`.
- [ ] **Do not rely on the player's clock.** The SDK takes the time from our answers. It needs a clock from the engine that only runs forward, also while the device sleeps.
  - Check: set the computer's clock an hour back, start the game and play for five minutes. `played_minutes` goes up by four or five. Scenario `heartbeats`.

## 7. Chapters

- [ ] **Give each chapter an ID that never changes**, such as `ch3`: up to 64 letters, digits, `.`, `_` or `-`. A chapter keeps its ID when it gets another title.
  - Check: the founders have the list of IDs, in order and with titles, and know which one is the last.
- [ ] **Report each chapter when the player gets there:** `StreamerPay.Chapter("ch3")` in Unity, `UStreamerPay::Chapter` in Unreal, `StreamerPay.chapter("ch3")` in Godot. Do it in every copy. The SDK sends it only from a creator copy.
  - Check: `{"do": "reset", "kind": "creator"}`, activate and play through: `chapters` has every ID, in order. After `{"do": "reset"}` it stays empty, however far you play. Scenario `chapters`.

## 8. Crash logs

- [ ] **Have the release build write a log.** Unity and Godot do. Unreal does not, unless `bUseLoggingInShipping` is on in the `*.Target.cs` file.
  - Check: play the release build and find its log. The one from the run before is still there too.
- [ ] **Write nothing personal into it:** no names, no email addresses, no chat, and nothing that the SDK keeps.
  - Check: read the log of a run from the activation to the end. There is no name in it, and no `eyJ`, which is how a licence token begins.
- [ ] **Leave the question to the player.** After a crash the SDK asks if it may send the log. It never sends one unasked (Game Licence 9.3), so do not answer for the player.
  - Check: play, end the game with the task manager, start it again and say no. `requests` has no `reportCrash`. Do it again and say yes. Now it has one, and an `uploadFile`. Scenario `crash-log`.
- [ ] **Start the SDK first of all,** before the game loads anything large. A crash before that leaves no trace, and "the game does not start" is what the log is for.
  - Check: install the game anew, and end it with the task manager while it asks for the activation. The next start asks for the log. Scenario `crash-early`.

## 9. Badge

Only a creator copy has one: `{"do": "reset", "kind": "creator"}`.

- [ ] **Choose the corner** where your HUD is not, in the SDK's settings. A streamer can choose another one.
  - Check: play for ten minutes with the badge in size L, 52 px high and 48 px from the edges. It covers no HUD, no subtitles and no button prompts.
- [ ] **Hide it in cutscenes** with `SetBadgeVisible(false)`, and show it again afterwards.
  - Check: watch each cutscene, then skip each one. The badge is gone while it runs, and is back after both.
- [ ] **Keep F8 free**, or give the badge another key. Give it no button on a controller.
  - Check: the key hides the badge and shows it again, and does nothing else in your game.
- [ ] **Connect your options for less motion and less flashing**, at the start and whenever they change. While one is on, the badge does not flash (Game Licence 11.3).
  - Check: send `{"do": "set_badge", "enabled": true, "sale_flash": true}`, start the game, and send `{"do": "sell"}`. The badge flashes once within half a minute. Turn the option on and sell again: it does not flash. The buttons on the SDK's screens no longer grow when they have the focus.
- [ ] **Leave the words to the SDK.** The code and the site's address come from the server, and can change.
  - Check: no picture and no text of your game has them.

## 10. Conformance run

- [ ] **Run the SDK's sample project through the scenarios**, in your engine version, with your build settings and on each system you ship on. Do it again after a change of engine version and with each new SDK. Start the sample project when this asks for it:

  ```bash
  pnpm conformance run
  ```

  - Check: the last line says that it passes all scenarios.

For whoever works on an SDK: a scenario that fails says what the SDK does wrong. `pnpm conformance list` names them all, `pnpm conformance run --only update,older-manifest` runs some, and `sdks/conformance/src/control.ts` says how a sample project takes part.

## 11. For the store page

The founders put these on the page. Every picture comes with one sentence that says what it shows, for people who cannot see it.

- [ ] **Key art:** 3840×2160, with the title and whatever matters most inside the middle 60%.
  - Check: cut it to 21:9 and to 4:5. Both still show them whole.
- [ ] **Capsule:** 1200×1600, with the title.
  - Check: make it 300 px wide. You can still read the title.
- [ ] **Logo:** SVG, or PNG with a transparent background.
  - Check: put it on black and on white. It works on both.
- [ ] **Screenshots:** 6 to 10, at 1920×1080.
  - Check: all are from the game as players get it, with no test text and no badge in them.
- [ ] **Trailer**, if you have one: with a still picture to show before it plays, and captions as a WebVTT file.
  - Check: watch it without sound. The captions say what is spoken, and which sounds matter.
- [ ] **Texts:** one sentence that says what the game is, its genres, a few short features, who made it, and what computer it needs, at least and at best.
  - Check: the game runs well on a computer that has just what you call the minimum.
- [ ] **Content notice:** what can upset or harm somebody, flashing lights included, and the age it is for. The horror game's page shows it before anything plays.
  - Check: somebody who has not worked on the game plays it through, and misses nothing in the list.

## 12. The build for the store

- [ ] **Make one file that a player can open:** `.zip`, `.exe` or `.msi` for Windows, `.dmg`, `.pkg` or `.zip` for macOS.
  - Check: it installs and runs on a computer that has never had the game or the engine.
- [ ] **Install without an administrator.** On Windows, for this user only, under `%LOCALAPPDATA%`.
  - Check: a user without administrator rights installs it, and an update over it, and is asked for no password.
- [ ] **Need no other store.** Nothing that belongs to Steam or another store has to be there.
  - Check: it runs on a computer without them.
- [ ] **Use the settings of a release:** the right column of the table above, no development build, no console, no cheats.
  - Check: a second person reads the settings of the file that goes out.
- [ ] **Name what others made:** the engine, fonts, sounds and code, with their licences, in the credits or in a file that comes with the game (Game Licence 12.3). The SDK's fonts are among them.
  - Check: everything in the project that you did not make is in it.
- [ ] **Have the rights to stream all music and sound** (Game Licence 7.7).
  - Check: upload a private video with all of the music to YouTube. Nobody claims it.
- [ ] **Sign the build, if the founders have decided to** (plan 8.7). A Mac build that is not signed and notarized does not open after a download.
  - Check: download it with a browser on another computer. macOS opens it, and Windows names the company.
- [ ] **Publish it.** A founder does this (`docs/key-ceremony.md`, "Publishing a build"). Every build has a new version.
  - Check: the console lists it, and says that the stored file is the right one.

## 13. The whole way once

- [ ] **Do it as a buyer, on staging**, with a build like the one from step 12, but with the settings for staging: buy the game with a test card, download it from the library in a browser, install it, activate it with your phone, play for ten minutes and quit.
  - Check: the library shows your computer under "Manage devices", and "Request refund" gives the money back at once. If your playtime had not arrived, it would ask you to open the game online first.
