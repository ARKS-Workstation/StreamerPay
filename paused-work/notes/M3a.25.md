## Verified

- **The founder's button.** Games > Free copies has "Send the invitations" on a game whose playtest runs (audit action `game.tell_playtest`). It is off, and says why, until the playtest channel has a published build whose manifest is still good, and the wording of the invitation is approved. The dialog says how many creators get the invitation and how many leads get E3, or why no lead does. Afterwards the card shows how many creators know the end and how many leads got E3. "Move the end" and "End now" say who gets an email about it.
- **Creators** with a playtest copy (so full tier, with a verified channel) get the invitation once, whoever gets a copy later too. It names the end of the playtest. When that moves they hear the new one beside the old one. When it ends before the day they were told, they hear that it is over. The worker's new job `playtest-mail` works that out every minute from what each creator was told last (`playtest_mails`, migration 0078), so a worker that was down, an end that moved twice and an end that moved back need nothing of their own.
- **The validator and the gate.** An invitation cannot be approved with a figure outside a slot, with a link that is not ours, or without the slot for the end. As it goes, the send job checks the filled words again, the switch "News and invitations", a pause, an unsubscribe and a bounce, and waits for a stream to end, a day at most. An email whose end has moved while it waited is cancelled as `overtaken`, and the next look queues the right one.
- **Leads** who had E1, and E2 at least four days ago, get E3 as a Note with the one sign-in button, 100 an hour at most. `lead_waves`, a paused wave and an unsettled reply hold it like E1 and E2. If the playtest ends before a lead's turn, their E3 is put back and waits for the next playtest or the launch. T31 is tested over three playtests in a row: the lead gets three emails, and the database refuses another.
- **The Launch template** (`packages/emails/src/templates/launch.tsx`): key art from edge to edge, the game's name, one paragraph, one button. The site makes the picture smaller (`/_next/image`), because the art itself is 3840 pixels wide. LG.4 can use it for the launch email as it is.
- **The first wordings** of E3 (`e3_playtest`) and of the invitation (`playtest_invite`) are seeded as drafts, and `docs/emails` shows them.
- **Tests:** `packages/db/src/playtest-mail.test.ts` (18, as `sp_app`), `apps/worker/src/playtest-mail.test.ts` (18, from the button to the email that goes out), `packages/emails/src/playtest.test.ts` (10), `packages/db/src/lead-next.test.ts` (9), `apps/web/free-copies.test.ts` (4) and `variants.test.ts` (13). I broke 86 lines on purpose: two could never matter and are gone, five needed a better test, and all the others were noticed at once. Typecheck and lint of the touched packages and their importers are clean, and the secret scan finds nothing.
- **Browser:** @@BROWSER@@

## Deviations

- **The 14 days do not count or hold an invitation,** and nothing that a creator does cancels it. The task says "through the gate", plan 11.4 calls every announcement a nudge, and Creator Terms 26.3 (d) say that an invitation to a playtest is no tip. I followed the terms and M1b.32. The other checks of the gate apply.
- **The words about a moved or an early end are code,** not approved wordings. We promise to tell creators when a playtest ends (Game Licence 10.6), so this must not wait for an approval. The founders can read them in `packages/emails/src/playtest.ts`.
- **E3 comes four days after E2 at the earliest** (`E3_AFTER_E2_DAYS`), **100 an hour at most** (`E3_PER_HOUR`), **and only for a playtest that runs for more than 3 days** (`E3_NEEDS_DAYS_LEFT`). The plan names none of these. A lead gets one E3 for good, so one about a playtest that is nearly over would be wasted.
- **E3 names no day.** If the day moved, a lead could not be told, because there is no fourth email.
- **The steps are `e3_playtest` and, for LG.4, `e3_launch`** instead of one step `e3`. With one step, the wording about a playtest could go out at the launch.
- **`lead_waves` stops the invitations too,** because they leave from the same subdomain as the emails to leads.
- **Migration 0078 sets the list of cancel reasons with `overtaken` in it,** word for word as your 0192 does, so that this commit works by itself. 0192 sets the same list again. In `apps/worker/src/messages.ts`, `packages/db/src/schema/messages.ts` and `history-copy.ts` the lines about `overtaken` are the same as on `stream/payouts`.

## Owners

- **Approve the two wordings** in the console under Messages before the first playtest. Without E3's, leads hear nothing and an alert says so.
- **Privacy Policy 17.1** says that the playtest invitation goes "When a playtest opens". It should read "When a playtest opens, and when its end moves". I did not change the draft.

## For later tasks

- **M2.17 (the library page) has to be there before the first invitation goes out.** Its button leads to `/library`. The page should show the playtest build and the day it ends.
- **LG.4:** add the step `e3_launch`, and let the template `lead.e3` choose by what the email is about: a playtest has a row in `playtest_mails`. The launch is one more kind of news beside `playtestForLeads` in the sequence job. The hourly limit is there (`perHour` in `sequenceStepGate`).
- **No brake of its own:** a wave pauses itself on bounces and complaints about E1 and E2 only, as you wrote. If people report E3 as spam, only a founder can stop it, with `lead_waves`. LG.4 sends more of them, so it might want a brake.
- **M1a.40 (the games' art):** the key art goes into this email as soon as `game_media` has a row for it.
