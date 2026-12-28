# StreamerPay SDK for Unreal

It activates the game, keeps its licence, counts playtime, finds updates, reports crashes and shows the badge of a creator copy (plan 8.6).

- **For:** Unreal Engine 5.3 to 5.6, on Windows and macOS. It compiles on Linux too, but StreamerPay has no Linux builds, so switch it off there.
- **State:** the part that decides passes every scenario of `sdks/conformance` from the command line. Nobody has opened the plugin in Unreal yet: start with [First look in the editor](#first-look-in-the-editor).

| Folder | What is in it |
|---|---|
| `StreamerPay` | The plugin. This is all that goes into a game |
| `Sample` | A small game that makes every call. It needs this repository around it |
| `check` | What can be checked without Unreal: `sdks/unreal/check/check.sh` |

`docs/sdk-integration-checklist.md` has the checks for a finished game. This page says how to get there.

## Put it into a game

### 1. Copy the plugin

Copy the folder `StreamerPay` to `YourGame/Plugins/StreamerPay`, and write down which commit it is from. Then generate the project files again and build the game. A project without any C++ needs a C++ class first (Tools > New C++ Class), or a plugin that somebody has built with `RunUAT BuildPlugin`.

There is nothing to put into a map. The SDK starts with the game instance, before your first map loads, and ends with it.

### 2. Fill in the settings

They are in Project Settings > Game > StreamerPay. `Release` is for Shipping builds, and `Development` for the editor and every other build.

| Setting | What goes there |
|---|---|
| Release > Api Address | The live address, from the founders. A Shipping build refuses one without `https` |
| Release > Game Id | `horror`, `cozy` or `szr` |
| Release > Issuer | `streamerpay`, or `streamerpay-staging` for a test on staging |
| Release > Licence Keys and Release Keys | The keys that `packages/config/signing-keys.json` calls `current` and `next`, two of each kind. `kid` is the Id, `n` the Modulus and `e` the Exponent |
| Development | The test server, as in the checklist, "The settings of a build" |
| Channel | `Stable`, or `Playtest` for a playtest build |
| Version | The one that goes to `release-cli`, such as `1.3.0`. If it is empty, it is your Project Version, which then needs three numbers |
| Library Address | The library page of the store. A player can go there when a download does not start |
| Badge Corner, Badge Key | Where your HUD is not, and a key that your game does not use |

In `Config/DefaultGame.ini` it looks like this. Every word in capitals is a placeholder:

```ini
[/Script/StreamerPay.StreamerPaySettings]
bEnabled=True
Channel=Stable
Version=1.3.0
Release=(ApiAddress="https://API-ADDRESS",GameId="GAME-ID",Issuer="streamerpay",LicenceKeys=((Id="KID-CURRENT",Modulus="N-CURRENT",Exponent="AQAB"),(Id="KID-NEXT",Modulus="N-NEXT",Exponent="AQAB")),ReleaseKeys=((Id="KID-CURRENT",Modulus="N-CURRENT",Exponent="AQAB"),(Id="KID-NEXT",Modulus="N-NEXT",Exponent="AQAB")))
LibraryAddress="https://LIBRARY-ADDRESS"
```

**They have to be in `Config/DefaultGame.ini`,** which is where the editor saves them. A Shipping build reads what decides about the licence from that packaged file alone: whether the SDK is on, the addresses, the keys, the game, the channel and the version. It does not go by Unreal's other config files, such as `WindowsGame.ini` or `Config/Custom`, because the last of those files is one that a player can write. Package the text files (leave "Make Binary Config" off), or the SDK finds no settings.

If something is wrong with them, the game stands still behind a screen that says what, and the log says it too. A Shipping build also refuses the TEST keys.

### 3. Open your main menu when the player may play

This is the one call that every game needs. The SDK shows whatever comes before: the question about the last crash, the licence agreement and the code. Your event runs when the player may play, and from then on playtime counts, with menus and pauses.

```cpp
#include "StreamerPay.h"

void AMyMenuMode::BeginPlay()
{
	Super::BeginPlay();
	FStreamerPayEvent Event;
	Event.BindDynamic(this, &AMyMenuMode::OpenMainMenu); // a UFUNCTION() without parameters
	UStreamerPay::WhenMayPlay(Event);
}
```

For C++, add `"StreamerPay"` to `PublicDependencyModuleNames` in your `*.Build.cs`. In Blueprint, call **When May Play** from Event BeginPlay, and connect its Event pin to a custom event that opens your menu.

### 4. Tell it what goes on

| Call, in C++ and as a Blueprint node | When |
|---|---|
| `UStreamerPay::SetInMenu(false)` | Play begins or goes on. The SDK shows no prompt until the next menu |
| `UStreamerPay::SetInMenu(true)` | Your main menu or your pause menu opens. An update, "go online once" and the end of a licence are said here |
| `UStreamerPay::Chapter(TEXT("ch3"))` | The player gets to a chapter. Do it in every copy: only a creator copy sends it |
| `UStreamerPay::SetBadgeVisible(false)` | A cutscene begins. `true` when it is over or skipped |
| `UStreamerPay::SetReduceMotion(true)` | Your option for less motion or less flashing is on. Say it at the start and at each change |
| `UStreamerPay::OpenBadgeSettings()` | A button in your options, for those who play with a controller. `IsCreatorCopy()` says who needs it |
| `UStreamerPay::MayPlay()` | Whether the player may play now, such as before you load a level |

You do not have to report how the player quits. Every normal way out ends the game instance, and the SDK ends the session with it. It takes at most 1.5 seconds for that.

While a screen of the SDK is open, it takes every key, the controller and the mouse, so your menus do not react. You need not change your input mode for it.

### 5. Build in the licence agreement, if you like

Without it, the SDK shows the address of the agreement and opens it in the browser. To show the text in the game, save it as `Content/StreamerPay/Eula-<version>.txt`, such as `Eula-1.2.0.txt`, word for word from the address in `eula.url`, as plain text in UTF-8. Then add `StreamerPay` to Project Settings > Packaging > "Additional Non-Asset Directories to Package". The text of another version than the one in force is never shown.

### 6. Have the release build write a log

A crash is reported with the log of that run, and a Shipping build of Unreal writes none. Switch it on in `YourGame.Target.cs`:

```csharp
bUseLoggingInShipping = true;
```

This changes the engine itself, so it needs an engine that is built from source. The one from the Epic Games Launcher refuses it, and then crashes are reported without a log.

The SDK takes the names of the player's account and computer, folders of users, email and IP addresses, tokens and signed links out of the log before it keeps it. It cannot know what your game writes, so write nothing personal.

### 7. Package it

The fonts of the plugin go along by themselves. Name them in your credits: Familjen Grotesk and JetBrains Mono, both under the SIL Open Font License 1.1. Its texts are beside them.

## A build that is sold in another store

Switch `bEnabled` off in that build. The SDK then asks for nothing, sends nothing, stores nothing and shows nothing. `WhenMayPlay` runs its event at once, `MayPlay` is always true, and the other calls do nothing, so your code stays the same.

There are two ways to do it. Either set `bEnabled=False` in the `Config/DefaultGame.ini` that this build is made from, or leave the settings alone and add `ProjectDefinitions.Add("STREAMERPAY_OFF=1");` to the `*.Target.cs` of that build. Then have a second person check that the finished build shows no screen of the SDK.

## What it keeps on the device

All of it is in `Saved/StreamerPay`. For a Shipping build on Windows that is `%LOCALAPPDATA%\YourGame\Saved\StreamerPay`.

| File | What is in it |
|---|---|
| `licence` | The install ID and the tokens. Windows protects it for the person who is signed in (DPAPI). On macOS it is no file, but the entry "StreamerPay GAME-ID" in the Keychain. Where neither works, it is encrypted for this install, whose ID is in `install` |
| `queue` | What waits to be sent, such as playtime and chapters, and what the SDK has to remember |
| `crash-log` | The log of the last crash, until it is sent, refused or 30 days old |

To start over as a new install, quit the game and delete the folder. On macOS also run `security delete-generic-password -s "StreamerPay GAME-ID"`.

## First look in the editor

This is the way through the plugin for the first person who has Unreal in front of them (task M3b.A9), in order. You need this repository with `pnpm install` done.

### 1. Does it build?

Open `sdks/unreal/Sample/StreamerPaySample.uproject`. For another engine version than 5.3, first right-click it and choose "Switch Unreal Engine version". Build the target `StreamerPaySampleEditor`: on Windows and on macOS, and with each engine version that a game uses. Later, also package your own game with the plugin in its `Plugins` folder.

### 2. Does it pass?

The first command waits for the second one. Its last line has to say that the sample passes all scenarios.

```bash
pnpm conformance run
UnrealEditor "<path>/sdks/unreal/Sample/StreamerPaySample.uproject" -game -windowed -ResX=1280 -ResY=720 -log -StreamerPayRunner=http://127.0.0.1:4010
```

`-StreamerPayRunner=` is how the sample gets the runner's address. The requests, the files and the protected storage are Unreal's own in this. Only the clocks, the network and the log are the runner's.

### 3. What does it look like?

Run `pnpm conformance mock`, and play the sample as a Standalone Game (the arrow beside Play). `MOCK` in the table is `curl http://127.0.0.1:4010/mock -d` in another terminal, on Windows in Git Bash.

| Do | See |
|---|---|
| Start with an empty `Sample/Saved/StreamerPay` | "Game Licence", with an address and three buttons. "Accept" has a yellow ring around it and is a little larger |
| Press Down, Up and Tab, and move the mouse over the buttons | The ring goes along and stops at both ends. The button with the ring names the key Enter |
| Take a controller | The buttons name A and B, or × and O on a PlayStation controller |
| Press "Accept" | The code in two groups of four, the address and one sentence |
| `MOCK '{"do": "approve", "user_code": "WDJBMJHT"}'`, with your code | Within ten seconds, the menu of the sample |
| Quit, and start again | The menu at once |
| On Windows: `MOCK '{"do": "publish", "version": "99.0.0", "manifest_seq": 2, "notes": "The door opens again."}'`, and start again | "Update ready: v99.0.0" before the menu, with the notes. Esc is "Later". "Download" opens the browser |
| The same with `"version": "99.0.1", "manifest_seq": 3, "required": true` | "This version is no longer supported." The game cannot be played |
| `MOCK '{"do": "reset", "kind": "creator"}'`, delete `Sample/Saved/StreamerPay`, and activate again | The badge at the top left, 48 px from the edges |
| F8, then "Start a cutscene", then "Badge" | Each one hides the badge and shows it again |
| `MOCK '{"do": "set_badge", "enabled": true, "sale_flash": true}'`, start again, then `MOCK '{"do": "sell"}'` | The border lights up once within half a minute. With "Less motion: on" it does not |
| End the program with the task manager, and start again | "The game crashed last time". After "Send the log", `MOCK '{"do": "look"}'` has a crash in it |

Do it at 1280×720, 1920×1080 and 3840×2160. Nothing is cut off, and everything keeps its proportions. Keep a picture of each screen: they are compared with those of the Unity sample (design 12.6).

### 4. What only Unreal can show

Here the plugin relies on what the documentation of the engine says. Look at each of these:

- **A player's own settings:** in a packaged Shipping build, write a `Game.ini` into `Saved/Config/Windows` with `[/Script/StreamerPay.StreamerPaySettings]` and `bEnabled=False`. The game still asks for the activation.
- **Fonts:** headings are in Familjen Grotesk and codes in JetBrains Mono, in a packaged build too. If not, the files are not where `FStreamerPayStyle` looks for them.
- **Mouse:** in a game that has caught the mouse ("Game Only"), the cursor is there and the buttons can be clicked.
- **Other plugins:** in a game with Common UI, a controller reaches the buttons of the SDK and not those of the game.
- **Play in Editor:** keys go to the SDK only while the game's viewport has the focus. F8 is also the editor's own key for "Eject", so choose another one while you work.
- **Called early:** `When May Play` in the Event Init of a game instance opens the menu, too.
- **Play As Client:** with that net mode in the editor, the client shows the screens of the SDK, and not the hidden server.
- **Every way out:** Quit, Alt+F4, the close button, Cmd+Q, and signing out of Windows. The mock has one more `endSession` each time, and the next start asks about no crash.
- **Sleep:** let the computer sleep for a few minutes during play. `played_minutes` leaves them out, and goes on afterwards.
- **Storage:** on Windows nobody can read `licence`. On macOS a signed build never asks for the password of the Keychain. An unsigned one may ask after each new build.
- **Frames:** `stat unit` shows no hitch when a minute is over and the queue is written.
- **Log:** the one that arrives has no name in it, no `eyJ` and no `Signature=`.
- **Network:** start the game without a connection. It says "This computer is offline", and not "Can't reach StreamerPay".

## For whoever works on it

- **`StreamerPayCore`** decides everything, in C++17 without a type of Unreal. It is a port of `sdks/conformance/reference`, file by file. What each screen says is in `Front.cpp`, and the numbers of the design are in `Design.h`.
- **`StreamerPay`** gives it Unreal: requests, files, the clock, and the screens in Slate. Keep decisions out of it, since nothing tests them there.
- **`check/check.sh`** compiles both, runs the core tests with and without sanitizers, and plays all scenarios of the conformance suite. On Ubuntu 24.04 it needs `clang`, `libclang-rt-18-dev`, `cmake`, `libssl-dev` and `libcurl4-openssl-dev`, besides Node and pnpm. The engine layer is compiled against stand-ins for Unreal's types. That finds typing mistakes, and nothing else.
- **`RunnerGame.cpp`** in the sample is the game that the conformance runner plays. The check runs it from the command line, and the sample runs it inside of Unreal.
