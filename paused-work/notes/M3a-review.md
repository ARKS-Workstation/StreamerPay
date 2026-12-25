# M3a review: releases, licences, playtime

Three commits on `stream/fixgame`, one for each list of findings. All 25 were confirmed by the second reader, and all 25 are dealt with here. Migrations 0235 to 0239.

## Verified

**Releases, the release CLI, manifests, downloads** (`0235_build_files`)

- **A build swapped in the bucket after its check.** The worker asks the bucket in every run for the ETag of the builds that players get, reads a changed one again, and until then nobody gets a link. Where the bucket keeps versions, links name the version that was checked. Alert `release_file:<id>`, with how many links went out since the change.
- **A required update stopped being required with the next release.** `min_supported` now starts from the oldest version that plays under the live release, and the command shows what would play again.
- **Going back let cut-off versions play again.** The same default for `rollback`, which takes `--min-supported`; after a required way back it asks for that or `--required`.
- **The same file under another version or as another game.** `release-cli` refuses it unless `--same-file` is given, and the console says it on the row and before publishing. Not refused for good, since the mistake may be the version that is out.
- **A mended build kept its Publish button.** A later number for the same version takes it away (`mendedBy`), and `publishRelease` refuses it too.
- **`release-cli` signed what the server told it to.** Before the key is used it shows everything with what differs from the last signed manifest (read from the bucket, checked with the shipped keys), warns of an OLDER version, wants `--version` for `renew`, and has the founder type the version. Numbers more than 1,000 ahead, and manifests that no key of ours signed, stop it.
- **Playtest builds never heard of an update again.** They follow `stable` once their licence is no playtest's, `early` falls back after `wrong_licence_kind`, and another channel only offers newer versions. New scenario `left-channel`.
- **A way back past a key rotation** is refused without `--trust-former-key`, and says what that means.
- **Numbers after a database restore** go on from the highest one in the bucket. `docs/db.md`, "Restoring a backup", step 5.
- **A rollback whose file is wrong or gone** can be finished with `--build`.

**Licences and activation** (`0236_install_ids_forgotten`)

- **After a refund, or once its device was removed, an online game played on for 30 days.** The contract, the reference client and the suite now say: tell the player, let the running session finish, ask for an activation at the next start. `licence_ended` counts, and `invalid_grant` that follows `licence_revoked`. A game without a connection plays until its token runs out, and so does one whose account was deleted (Buyer Terms 21.2) or whose licence is on hold. After `licence_ended` the refresh token is kept and tried at each start, so a refund that fails brings the game back by itself. Scenarios `licence-ends` (turned round) and `licence-stays`.
- **Anybody with a Twitch account got all three games.** `CREATOR_COPIES_FOR` in `@sp/config` is `'full_tier'`. Whoever has a copy keeps it, and a streamer who reaches the full tier gets theirs then.
- **The limit of three devices can be got round.** The job `shared-copies` tells the founders of each copy that more than 6 installs hold a live token for (`shared_copy:<licence>`, with the person's page). Nothing is refused.
- **The free-copies job slowed down with the square of the streamers.** Two conditions that can use an index in place of one that could not; a test holds 3,000 creators to a time limit.
- **Closing only the streamer's account ended a bought game.** A device whose copy has ended moves to another copy of the same person with a free place, and keeps the licence agreement it accepted.
- **Two computers with a copied install ended each other's tokens.** A replaced refresh token removes the device and answers the new code `refresh_token_reused`; the game then takes a new install ID. Scenario `copied-install`.
- **The install ID stayed in `terms_acceptances`** after the game and the account were gone. A random one takes its place.

**Playtime, crash reports, badge, conformance** (`0237_refused_play`, `0238_events_by_day`, `0239_crash_logs_gone`)

- **Ended licences:** as above; the badge of a streamer whose account is gone goes too.
- **Offline play under a wrong clock was refused and forgotten.** `play_sessions.refused_minutes` keeps how much it was, also when the same install claims an hour twice. Where counted and refused minutes reach the limit together, a person decides (`unclear_playtime`) and the refund does not go out by itself.
- **One free account could fill the database with chapters.** 5,000 a day for each licence (`CHAPTER_EVENTS_PER_LICENCE`), counted by when they came, then `rate_limited` with `Retry-After`. The watchdog raises `db_size` above 5 GB.
- **Play counted twice when answers got lost and the device's clock was wrong.** The reference client goes by the `Date` of our answers and the engine's uptime, and moves what it wrote before the first answer. The `heartbeats` scenario runs with a clock an hour behind too.
- **A crash log was thrown away when the licence token was refused.** It is sent again without the token. Scenario `crash-without-licence`.
- **A crash before play began was never noticed.** A mark is saved at the start and taken away at quitting. Scenario `crash-early`.
- **An unanswered crash log waited for ever.** It goes after 30 days. Scenario `crash-old`.
- **A deleted account left its crash logs in the bucket.** `forget_player` writes down where they are, and the job `crash-log-delete` deletes them.

## Deviations

- **Free creator copies wait for the full tier** (`CREATOR_COPIES_FOR`), and plan 9.2 gives them to every creator. Creator Terms 5.4 and 22.1 (a) are brought in line: 5.4 listed all that the limited tier lacks, so it promised the copies. The third email at a launch (E3) says "If your channel is at least a month old and active" now; its seed in 0194 was changed in place.
- **An online game stops after a refund** at its next start, not at the end of its 30 days (plan 8.3 and 13 name only the offline token).
- **`refresh_token_reused`** is a new error code, and an install ID is made for good only until that answer. The device gives its place back then.
- **A person decides a refund when a device sent play that we could not count** and it would come to 2 hours with it (plan 6.6 has no such line). Refund Policy 6.1, 6.5, 8.1 and 15.1, and Buyer Terms 15.5 (f) and 15.8, say so.
- **A crash is a run that did not end with the player quitting,** also before the activation and outside a session (plan 8.6: "a session with no end").
- **Offline play goes by our clock** as soon as we have answered in a run, and by the device's clock only before that (plan 8.5: "the device's clock").
- **5,000 chapters a day for each licence** beside the limit on requests, and the alert `db_size` at 5 GB, half of the disk of the smallest plan as we know it.
- **`release-cli` asks for more:** the version has to be typed, `renew` needs `--version`, and there are `--min-supported` and `--build` for `rollback`, `--build` for `renew`, `--same-file` and `--trust-former-key`.
- **A build whose file changed is given to nobody** until it was read again, also when it is a required update: then nobody can play that version's way in for a minute or two. With versioning on, nobody waits.
- **More than 6 computers** (`SHARED_COPY_DEVICES`) is what makes a copy look shared (plan 13 has no number).
- **Still so:** somebody who blocks our server in a firewall plays on after a refund, as the tracker's owners' list says, because to the game that is an outage (Buyer Terms 10.7).

## Owners

- **Should only channels at full tier (30 days old, active in the last 60 days) get the free creator copies, or every creator, as the plan says?** Every Twitch account could have all three games for nothing otherwise. What it costs: a limited channel becomes full with gameplay and one cleared sale, so a small one has to buy the game first or get a review copy from a founder. A founder can give only a review copy by hand today, and that one has no badge.
- **Should a copy on more than 6 computers be refused,** not only shown to you? Then Buyer Terms 10.4 and Game Licence 4.4 have to say so before the first sale (17.4 limits what can be tightened later).
- **Turn versioning on for the builds bucket** (`docs/infra.md` has the command), first on staging: a link has to work with its `versionId`, at the CDN's hostname too, and with the key that can only read.
- **A key for the worker that may write to the `crash-logs` bucket** (`CRASH_LOGS_*`, in both app specs), or logs of deleted accounts stay for 90 days.
- For the lawyer: the new lines in the Refund Policy and the Buyer Terms.

## For later tasks

- **M2.18:** `refundEligibility` can answer `review` with `unclear_playtime`, and the refund review has the path of that name. The buyer reads that a person looks at it (Refund Policy 6.5).
- **M3a.27 to M3a.35 and M3b (the engine SDKs):** `Screen` has `licence_over`, which the sample project has to report; new scenarios `left-channel`, `licence-stays`, `copied-install`, `crash-early`, `crash-without-licence` and `crash-old`; the engine's forward clock has to go on while the device sleeps.
- **M2.32:** what a deleted account leaves in the bucket is solved here; its button needs nothing more for it.
