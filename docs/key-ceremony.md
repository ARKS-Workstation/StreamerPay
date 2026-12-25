# Key ceremony

Two founders make the company's signing keys together, once before the first game is released (plan 8.4, P12). After that, only a rotation makes new ones. Set aside an hour. What the release key is then used for is under "Publishing a build".

## The keys

| Key              | Signs                            | Where its private half is                                                |
| ---------------- | -------------------------------- | ------------------------------------------------------------------------ |
| Release, current | Every update a game may install  | Offline only: one copy with each founder                                 |
| Release, next    | Nothing until the first rotation | Offline only: one copy with each founder, apart from the current one     |
| Licence, current | The licence tokens games play on | Offline, as above, and in the `LICENCE_SIGNING_KEY` setting of the `api` |
| Licence, next    | Nothing until the first rotation | Offline only, as above                                                   |

- Whoever has a release key and its passphrase can send any program to every player. That is why it never touches a server, a repository, an email or a chat.
- Each key is RSA-3072. Its ID, such as `release-1a2b3c4d5e6f`, comes from the key itself, so an ID can never be on the wrong key.
- The public halves are no secret. Every game ships with the current and the next one of each kind, which is what makes a rotation possible.

## Before you start

1. Both founders are in the same room.
2. One computer you trust, with an encrypted disk, the repository, and `pnpm install` done.
3. Four new USB sticks, marked A current, A next, B current and B next. Founder A keeps the first two, founder B the others.
4. Two passphrases, one for the current keys and one for the next: six random words each, from dice or a password manager. Both founders save both, each in their own password manager. A passphrase is never kept with a stick.

## The ceremony

1. Turn off the network on the computer.
2. Make the current keys on stick A current. The folder must not exist yet. Type the first passphrase, twice.

   ```bash
   pnpm release-cli keys generate --out /media/a-current/keys --slot current
   ```

3. Each founder writes down the two key IDs and fingerprints that it shows.
4. Copy the whole `keys` folder to stick B current.
5. Check every private key file on both sticks. Each founder types the passphrase for their own stick, and compares the fingerprint with the one written down.

   ```bash
   pnpm release-cli keys check --key /media/b-current/keys/release-1a2b3c4d5e6f.private.pem
   ```

6. Do steps 2 to 5 again with the second passphrase and the two next sticks.

   ```bash
   pnpm release-cli keys generate --out /media/a-next/keys --slot next
   ```

7. Turn the network on. Copy the entries of both `public-keys.json` files into `packages/config/signing-keys.json`, the release keys under `release` and the licence keys under `licence`. `pnpm exec vitest run tools/release-cli` refuses a list with a mistake in it. Compare the IDs in the commit with the ones on paper.
8. Put the current licence key into the settings of the `api`, on staging and on production. This sends it to the clipboard and shows nothing (`pbcopy` on a Mac, `clip` on Windows):

   ```bash
   pnpm --silent release-cli keys licence-secret --key /media/a-current/keys/licence-1a2b3c4d5e6f.private.pem | pbcopy
   ```

   Paste it into `LICENCE_SIGNING_KEY` in App Platform, marked as encrypted. Then copy something else, so it does not stay on the clipboard. The `api` refuses to start with a key that is not in the list of step 7, so deploy that commit first. Its log then says `serving the game API` and names the key's ID.

9. Each founder takes their two sticks to a different building, and keeps the current and the next one apart. Note the date, who was there, the four key IDs and where each stick is, in the company's records.

## Publishing a build

One founder does this on a computer that may open the release key (plan 8.4). The build goes into the private bucket, its manifest is signed on that computer, and the release then waits in the console. Players see nothing until a founder publishes it there. The settings it needs are in docs/secrets.md, "Game builds".

1. Write what is new in a text file, in plain words. Players read it before they update.
2. In the console, under Account, make a release token. It works for 8 hours, and only for this.
3. Plug in the stick with the current release key, and publish. It asks for the passphrase and then for the token:

   ```bash
   pnpm release-cli publish --game horror --platform windows --channel stable --version 1.0.3 --build /builds/horror-1.0.3.zip --notes /builds/horror-1.0.3.txt --key /media/a-current/keys/release-1a2b3c4d5e6f.private.pem
   ```

4. Read what it is about to sign, and type the version (below).
5. Take the stick out once the upload starts. The manifest is signed by then.
6. The stored file is compared with the manifest next, which takes a few minutes. Then publish the release in the console, under Releases.

- With `--required`, a game asks its player to update now. `--min-supported 1.0.2` names the oldest version that may go on playing. Without it, whoever cannot play now cannot play afterwards either: after a required release, that is every version before it.
- If the connection is lost, run the same command again. A build that arrived is not sent twice.
- A version belongs to one build for good, and a build to one version. A build that changed gets a new version, and is built with it: a game goes by the version inside it.

**Before it signs.** The key signs whatever you let it, for every player. So each command shows what it is about to sign, how that differs from what players have, and what our keys signed last, and then waits until you have typed the version. What players have is something that only the console can say, and whoever has got into our server can have it say anything. The commands on its Releases page come from there too. So stop, and ask the other founder, if

- the version is not the one that you came to sign, or it is called an OLDER one and you do not want to go back;
- the oldest version that may play is lower than before, and you do not know why;
- it says that players have something else than you think.

**A wrong file.** An alert says so when a release has no file or another one than its manifest names, and also when that happens later to a build that players have. Then nobody can download it. Send your own copy again: with `publish`, the same version and the same file for a build that players have now or that is new, and with `--build` for `renew` and `rollback`. If there was another file, someone else may have the key that writes to the bucket, so replace that key too.

**Signing again.** A manifest is good for a year, and the Releases page shows until when. Afterwards no game takes it, so nobody is told about an update any more. This signs the build that players have for another year. With `--required`, everyone who has an older version has to update to it. It needs no file:

```bash
pnpm release-cli renew --game horror --platform windows --channel stable --version 1.0.3 --key /media/a-current/keys/release-1a2b3c4d5e6f.private.pem
```

**Going back.** This gives players of a channel a build they had before. It is a new release with a higher number, since a game refuses a lower one. So nothing is ever deleted:

```bash
pnpm release-cli rollback --game horror --platform windows --channel stable --to 1.0.2 --key /media/a-current/keys/release-1a2b3c4d5e6f.private.pem
```

- Whoever could not play before cannot play afterwards either, unless you name another oldest version with `--min-supported`.
- Never go back behind a change of keys if somebody else may have the old key: that build still trusts it. After two changes it trusts none of ours, and never hears of an update again. `rollback` stops at such a build, and the Releases page marks it, but both go only by the key that signed it. One that was built before the new list and signed with the next key looks fine to them. So go by the version you wrote down under "Rotation". Mend the build and publish it as a new version instead.

Both are published in the console like any other release. The Releases page has the two commands ready to copy, under "Change" beside what players have.

## Rotation

Rotate when a stick or passphrase is lost or may have been read, when a founder with a copy leaves, or when a computer that opened a key turns out to be unsafe. Every game in the field already trusts the next key.

1. **Start using the next key.** For releases, sign the next one with it. For licences, put it in `LICENCE_SIGNING_KEY` as in step 8.
2. **Make a new next key** with steps 1 to 6. A run makes a key of each kind. If only one kind rotates, destroy the other new file.
3. **Update the list** in `packages/config/signing-keys.json`: the old key becomes `former`, the next one `current`, and the new one `next`. Then release every game with the new list, and write down the first version of each that has it, in the company's records. Nobody goes back behind that one.
4. **Drop the former licence key** from the list after 30 days, when the last token it signed has expired. A former release key stays there for good. It can sign nothing new, but `release-cli` checks the releases there are with it, and refuses to go on without it.

If someone else may have read a key, do it all the same day. Drop a licence key from the list at once: games that are online get a new token without the player noticing. A release key becomes `former` at once, so the console takes nothing more that it signs. But an installed game trusts the old key until it is updated, so release every game as a required update.

## If something is lost

- **One stick.** The key still works from the other copy. Rotate that key.
- **Both copies of a current key, or its passphrase.** Rotate, using the next key.
- **The current and the next release key.** Games keep running, but no installed game accepts an update again. Players have to download the new version from their library page. This is why the sticks are kept apart.
