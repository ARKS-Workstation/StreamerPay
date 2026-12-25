## Verified

Commit `@@REVIEW@@`, on top of `stream/next5` at `ce95745`. The ten findings of `ms-findings/review-5.md`, each with a test. I built this code, and all ten are real; `verdict-5.md` says the same. Where the second reader had a better fix than mine, I took it.

- **0, the quota:** one call to YouTube takes fifty videos, and the notice job made one call for each notice. One run now takes up to fifty of these jobs together, every 30 seconds, or at once while there are as many. 3,000 edited videos cost 60 units and not 3,000, also after an outage or a used-up quota. If the notices trickle in all day, they cost less than a third of it. The link check lets the streamers take turns, so a new video of somebody else's is looked at in the next run. Tests: 120 notices make three calls; YouTube's refusal costs one call for all of them; only what it does not show yet is looked up again; one that cannot be stored stops no other. A test with the real queue shows that only the job that failed is tried again.
- **1, a lost disconnect:** the daily comparison with Twitch forgets a channel whose subscriptions cost something, which is how Twitch counts them once their owner no longer authorizes us. If that is so for more than five channels and a tenth of all, or for every channel, nobody is forgotten and the founders are told (`eventsub_unauthorized`).
- **2, the weekly dumps:** `videos`, `youtube_broadcasts` and `channel_checks` are in a dump without their rows, and so is `recaps` (M4.6), which refers to `videos`: a restore would stop at it. A test fails when another table refers to one of these. After a restore the daily look finds the latest fifty videos of each channel again. Older ones, and those a streamer added by hand, are gone; `docs/db.md` says so.
- **3, codes in other languages:** "code promo MAYA", "código de creador MAYA", "codice sconto MAYA", "kod rabatowy MAYA" and a pointing hand between the two count now. So do "code - MAYA" and "code 🔥 MAYA", but only in capitals: "Learning to code - Maya" is about something else, and a stream that is not ours may leave no trace.
- **4, the game they moved on from:** for a game with a Twitch category, only its category says that it is on. `!game` and the streamer's page stop naming it 20 minutes after Twitch last listed the stream there, whatever the title still says.
- **5, stopping on YouTube:** a founder can stop watching a YouTube channel on the streamer's console page. It asks why, for the audit log, and deletes the channel with what we know of its videos.
- **6, two Twitch channels:** disconnecting one leaves the streamer live if they still have another. The next look at Twitch's list settles which one it was.
- **7, announced streams:** a waiting room makes nobody active. Its links are looked at again as the stream begins, or once it is over if we never saw it on. During the quick looks the next one is near anyway, so those stay as they are. `!game` does not say "last played" of a video that is only announced.
- **8, the tier:** Twitch is not asked about a channel whose owner has disconnected us, and nobody waits for an answer about it (`tier_unanswered`).
- **9, YouTube's link fetcher:** "Google-Youtube-Links" and other programs that only call themselves "compatible" are no viewers.
- @@REVIEWCHECKS@@

## Deviations

- **0:** a notice is handled up to 30 seconds after it came, not 2. The api says "maybe live" at once, as before.
- **3:** after "code" alone, a dash or an emoji counts only before a code in capitals. The reviewer would take any case. A title all in capitals can still be taken for one of ours ("LEARNING TO CODE - MAYA").
- **8:** the check is for Twitch only. A YouTube channel we stop watching loses its row, so nothing asks about it.
- **1:** the limit for many channels at once is mine. Whether Twitch really counts the cost like this is confirmed only at the live check (M1b.45). If it does not, the limit keeps us from forgetting everybody in one night.

## Owners

- **YouTube's 30 days and our backups:** the names and picture addresses of YouTube channels are still in the weekly dumps. It belongs to the question to Google that is open from M1b.23.

## Notes for other tasks

- **A new table that refers to `videos`** has to stand on the list `WITHOUT_ROWS` in `apps/worker/src/backup.ts` too.
- **`defineBatchJob`** in `apps/worker/src/jobs.ts` is for any job that comes in floods and costs less for many at once. The notices are its only user.
- `stopWatchingYouTube` is in `packages/db/src/youtube-storage.ts`, the button's words in `apps/web/lib/creator-actions.ts` (`watching`), and what a founder does in `docs/streamer-accounts.md`.
- **M1b.45** (live check): whether subscriptions really cost something once their owner has disconnected us, and what YouTube follows the links under a video with (put one under a video of the test channel and read the user agent in the server's log).
