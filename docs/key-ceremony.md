# Key ceremony

Two founders make the company's signing keys together, once before the first game is released (plan 8.4, P12). After that, only a rotation makes new ones. Set aside an hour.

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

## Rotation

Rotate when a stick or passphrase is lost or may have been read, when a founder with a copy leaves, or when a computer that opened a key turns out to be unsafe. Every game in the field already trusts the next key.

1. **Start using the next key.** For releases, sign the next one with it. For licences, put it in `LICENCE_SIGNING_KEY` as in step 8.
2. **Make a new next key** with steps 1 to 6. A run makes a key of each kind. If only one kind rotates, destroy the other new file.
3. **Update the list** in `packages/config/signing-keys.json`: the old key becomes `former`, the next one `current`, and the new one `next`. Then release every game with the new list.
4. **Drop the former key** from the list. A former licence key stays for 30 days, until the last token it signed has expired.

If someone else may have read a key, drop it at once instead. Games that are online get a new token without the player noticing. But an installed game trusts the old key until it is updated, so release every game as a required update the same day.

## If something is lost

- **One stick.** The key still works from the other copy. Rotate that key.
- **Both copies of a current key, or its passphrase.** Rotate, using the next key.
- **The current and the next release key.** Games keep running, but no installed game accepts an update again. Players have to download the new version from their library page. This is why the sticks are kept apart.
