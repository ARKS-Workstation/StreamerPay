# StreamerPay SDK for Unity

Activates a game that is sold on StreamerPay, keeps its licence, counts playtime, offers updates, sends the log of a crash if the player says yes, and shows the badge of a creator copy.

- **Unity** 2022.3 LTS or Unity 6, for Windows and macOS, with Mono or IL2CPP.
- **Input:** the older Input Manager, the newer Input System, or both. The SDK needs neither an `EventSystem` nor a setting of yours.
- **No other package.** It uses UI Toolkit and `UnityWebRequest`, which are part of Unity.

Nobody has opened it in Unity yet. The version stays below 1.0.0 until "First look in the editor" at the end of this page has been done.

## Put it into your game

Go through these steps in order. `docs/sdk-integration-checklist.md` in our repository then says how to see that each one works.

### 1. Add the package

In Unity: **Window > Package Manager > + > Add package from git URL**, with this address:

```
https://github.com/ARKS-Workstation/StreamerPay.git?path=/sdks/unity#<commit>
```

Put a commit behind the `#`, so that nothing changes by itself, and write down which one it is. Instead, you can copy the folder `sdks/unity` into your project, as `Packages/com.streamerpay.sdk`.

### 2. Set up the project

All of these are in **Edit > Project Settings > Player**.

| Setting | Set it to | Why |
| --- | --- | --- |
| Company Name, Product Name | What they will be for good | They name the folder that holds the licence. After a change, every player has to activate again. |
| Version | The version of the build, such as `1.3.0` | The SDK sends it, and compares it with the newest release. |
| Allow downloads over HTTP | Allowed in development builds | The test server has no HTTPS. |
| Use Player Log | On | It is the crash log. |
| Force Single Instance | On | A second window would take the first one for a crash. |

### 3. Start the SDK

Put this on an object in your very first scene, and nothing large next to it. It is all that a game needs to be activated, to be counted and to be updated.

```csharp
using StreamerPaySdk;
using UnityEngine;
using UnityEngine.SceneManagement;

public sealed class StreamerPayStart : MonoBehaviour
{
    private void Awake()
    {
        StreamerPay.Ready += () => SceneManager.LoadScene("MainMenu");
        StreamerPay.Start(Settings());
    }

    private static StreamerPaySettings Settings()
    {
#if UNITY_EDITOR || DEVELOPMENT_BUILD
        return new StreamerPaySettings
        {
            Api = "http://127.0.0.1:4010",
            Game = "horror",
            Issuer = "streamerpay-test",
            LicenceKeys =
            {
                new StreamerPayKey("<current licence key: kid>", "<n>"),
                new StreamerPayKey("<next licence key: kid>", "<n>"),
            },
            ReleaseKeys =
            {
                new StreamerPayKey("<current release key: kid>", "<n>"),
                new StreamerPayKey("<next release key: kid>", "<n>"),
            },
        };
#else
        return new StreamerPaySettings
        {
            Api = "https://<the live address>",
            Game = "<your game ID>",
            LicenceKeys =
            {
                new StreamerPayKey("<current licence key: kid>", "<n>"),
                new StreamerPayKey("<next licence key: kid>", "<n>"),
            },
            ReleaseKeys =
            {
                new StreamerPayKey("<current release key: kid>", "<n>"),
                new StreamerPayKey("<next release key: kid>", "<n>"),
            },
        };
#endif
    }
}
```

`Ready` comes once, when the player may play. A game that is activated gets it in its first frame, whatever our servers do. A new install first shows the licence agreement and a code.

### 4. Fill in the settings

| Setting | Development build | Release build |
| --- | --- | --- |
| `Api` | `http://127.0.0.1:4010`, the test server | The live address, from the founders. Nothing but `https` is taken. |
| `Game` | `horror`, whatever your game is | `horror`, `cozy` or `szr` |
| `Issuer` | `streamerpay-test` | `streamerpay`, which it is by itself, or `streamerpay-staging` for staging |
| `LicenceKeys`, `ReleaseKeys` | The four TEST keys | The current and the next key of each kind |
| `Channel` | `stable`, which it is by itself | The same, or `playtest` for a playtest build |
| `Version` | The one of the Player settings, by itself | The same. It is also the one that goes to `release-cli`. |
| `BadgeCorner` | The corner where your HUD is not | The same |
| `BadgeKey` | `KeyCode.F8`, by itself | Another function key or a letter, if your game uses F8 |

These two commands write the keys out, ready to paste. Run them in our repository, on Windows in Git Bash. First the TEST keys, for development builds only:

```bash
node -p 'require("./sdks/conformance/vectors/TEST-keys.json").keys.filter((k) => k.slot !== "unknown").map((k) => `${k.purpose}: new StreamerPayKey("${k.kid}", "${k.jwk.n}"),`).join("\n")'
```

Then ours, for release builds. The list is empty until the founders have made the keys (`docs/key-ceremony.md`):

```bash
node -p 'Object.entries(require("./packages/config/signing-keys.json")).flatMap(([purpose, keys]) => keys.filter((k) => k.slot !== "former").map((k) => `${purpose}: new StreamerPayKey("${k.kid}", "${k.n}", "${k.e}"),`)).join("\n")'
```

`Start` throws an error that names the setting if one has a mistake in it. In a release build that includes a TEST key and an address without `https`.

### 5. Tell the SDK what happens in your game

Make every call from the main thread. Before `Start`, all of them do nothing.

| Call | When |
| --- | --- |
| `StreamerPay.InMenu = true;` | A menu of yours opens. Only then does the SDK say that there is an update, that the player should go online once, or that this copy has ended. Set it to `false` when play goes on. |
| `if (StreamerPay.ScreenOpen) return;` | Before your menus react to input. It stays true until the end of the frame in which a screen closes, so the press that has closed it does not reach them. Menus with an `EventSystem` are switched off by the SDK itself, and get back what was selected. Until then, `EventSystem.current` is null. |
| `StreamerPay.Chapter("ch3");` | The player reaches a chapter. Do it in every copy: only a creator copy sends it. An ID has up to 64 letters, digits, `.`, `_` or `-`, and never changes. |
| `StreamerPay.SetBadgeVisible(false);` | A cutscene begins. Call it with `true` when it ends or is skipped. |
| `StreamerPay.ReduceMotion = on;` | At the start, and whenever the player changes your option for less motion. |
| `StreamerPay.ReduceFlashing = on;` | The same for your option for less flashing. |
| `StreamerPay.OpenBadgeSettings();` | From a menu item of yours that is there while `StreamerPay.HasBadge` is true. That can become true some seconds after `Ready`, so look at it for as long as the menu is open. The screen hides and shows the badge for players without a keyboard. |

There is nothing to call when the player quits. The SDK hears of it, holds the game for up to one and a half seconds, and sends the end of the session. What does not get through goes out at the next start.

"Quit game" on a screen of ours calls `Application.Quit()`. If your game cancels that in `Application.wantsToQuit` to ask whether the player is sure, let it through while `StreamerPay.ScreenOpen` is true: your question would be behind our screen.

### 6. Name the fonts

The screens bring Familjen Grotesk and JetBrains Mono, both under the SIL Open Font License 1.1. Name them in your credits, with the two texts `OFL-FamiljenGrotesk.txt` and `OFL-JetBrainsMono.txt` from `Runtime/Unity/Resources/StreamerPay/Fonts`.

## A build that is sold elsewhere

The licence, the update prompt and the badge belong to copies from StreamerPay. For another store:

- **Do not call `StreamerPay.Start`.** Every other call then does nothing, so the rest of your code stays as it is.
- **Go to your main menu yourself.** `Ready` never comes.
- **Leave the package in the project.** Your code names its types, and would not compile without it.

A scripting define such as `SOLD_ELSEWHERE` around the two lines in `Awake` is enough.

## Try it

- **The sample game** (Package Manager > StreamerPay > Samples) makes every call in one file. Paste the TEST keys into it, start `pnpm conformance mock` in our repository, and open the scene.
- **The conformance run** puts the SDK through every scenario of our suite, inside your engine and with your build settings. Import the sample "Conformance", start `pnpm conformance run` in our repository, and open the scene. A build takes the address of the runner from its command line: `-runner http://192.168.0.5:4010`. It has to be a development build, because the runner has no HTTPS.

## What it keeps on the player's computer

In `StreamerPay`, in the folder that Unity calls `Application.persistentDataPath`:

| File | What it holds |
| --- | --- |
| `licence.protected` | On Windows: the licence, encrypted by Windows for this user (DPAPI) |
| `licence` and `install` | Only where the system has no safe place, or refuses it: the licence, encrypted with the ID of this install |
| `queue` | Play and chapters that wait to be sent, for 30 days at most, and what the game has to remember |
| `crash-log` | The log of a crash, until the player has said yes or no, for 30 days at most |

On a Mac, the licence is in the Keychain, as `com.streamerpay.sdk.<game ID>`. Files that end in `.old` are the version before, in case the power fails.

To start over as a new install, delete the folder, and on a Mac the entry in the Keychain too. The Editor, a development build and a release build of the same game share both.

Nothing of it is in your log, and the SDK writes nothing about the player there.

## First look in the editor

Everything the SDK decides is tested without Unity. What follows only Unity can show. Do it once in 2022.3 and once in Unity 6, with the sample game and `pnpm conformance mock`, before anything of the SDK is called done (M3a.35).

| Look at | Do | You should see |
| --- | --- | --- |
| **The import** | Add the package to an empty project | No error and no warning in the console. `Runtime/Unity/Resources/StreamerPay/Panel` shows "Panel Settings" in the Inspector, with the theme `Theme`. |
| **The screens** | Open the scene of the sample game, paste the TEST keys, press Play | The licence agreement, then a code in large letters. Both in our fonts, dark, with a yellow ring around one button |
| **The sizes** | The same at 1280×720, 1920×1080, 3840×2160 and 21:9 | Nothing is cut off. The panel grows with the height. |
| **Your own menu after a screen** | With uGUI and a controller: select a button of your menu from code, open the badge settings from it, close them with B | The same button is selected again, and the press has done nothing in your menu. |
| **Alt+Enter** | On Windows in full screen, with "Allow Fullscreen Switch" on, while the licence agreement is shown | The game becomes a window. The agreement is still there, and nothing was accepted. |
| **Each input** | Go through the screens with the mouse alone, the keyboard alone, an Xbox and a PlayStation controller, with "Active Input Handling" on old, on new and on both | One step for each push of the stick. The buttons say `Enter`, `A` or `✕`. The menu behind does not react. With the older input system, a controller's directional buttons do nothing: the stick does. |
| **A Windows build** | IL2CPP, "Managed Stripping Level" on High. Activate, quit, start again | It is ready at once. `licence.protected` is there. If the screens are missing in the build only, its shaders are: say so. If no code is ever accepted, the linker took the crypto classes. |
| **A Mac build** | The same on macOS | It is ready at once, and no window asks for a password. "Keychain Access" has the entry. |
| **A locked Keychain** | On a Mac, with the game activated: lock the login keychain in "Keychain Access", start the game, and unlock it while the licence agreement is shown | Within a few seconds the game goes on by itself, with the same licence. |
| **Sleep** | Play on a Mac without a connection, close the lid for ten minutes, play on, go online | `played_minutes` of the test server has the minutes of play and not the sleep. The same on Windows |
| **Every way out** | Quit with the game's button, the window's button, Alt+F4 and Cmd+Q | Each time, `requests` of the test server ends with `endSession`, and the next start asks nothing |
| **A crash** | End the game with the task manager, start it, say yes | `uploadFile` in `requests`, with the log of the run before |
| **An update** | `{"do": "publish", "version": "99.0.0", "manifest_seq": 2, "notes": "The door in chapter 3 opens again."}` | The prompt comes in the menu and not during play. "Download" opens the browser. Long notes scroll with the wheel and the right stick. |
| **The badge** | `{"do": "reset", "kind": "creator"}`, then `{"do": "set_badge", "enabled": true, "sale_flash": true}` and `{"do": "sell"}` | 40 pixels high at 1080p, 48 from the edges. It flashes once, is gone in the cutscene, and F8 hides it. |
| **The time it takes** | Profiler, while the sample game plays | `Host.Update` stays far below a tenth of a millisecond and allocates nothing |
| **The scenarios** | The sample "Conformance", in the Editor and in both builds | The last line of the runner says that it passes all scenarios. |

## For whoever works on the SDK

- `Runtime/Core` is all that the SDK does, without a type of the engine: a port of `sdks/conformance/reference`, file by file. What each screen says is in `Pages.cs`, and which one comes when in `Front.cs`.
- `Runtime/Unity` connects it to the engine. Keep decisions out of it: nobody can test them there.
- `Editor` hands the linker our `link.xml`. Unity ignores such a file in a package.
- `Check~/check.sh` compiles and tests everything without Unity, and runs the conformance suite. Unity does not import folders whose name ends in `~`.
- Every file and folder that Unity imports needs its `.meta` file with an ID of its own. The check fails without it.
