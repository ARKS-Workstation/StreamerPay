# Email drafts, for the founders

E1, E2 (plan 11.2) and the sign-in reply (11.3) as a lead gets them, and the emails that a streamer
gets when a link is missing (10.4), a series has stopped, or nobody has bought (11.4). All are drafts: nothing is sent until a founder approves
them in the console (M1a.16, M1a.17), and a founder can rewrite them there.

| Email                                                   | When                                                        | Previews                                                                                                                                                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1, "About the revenue from your streams"               | Day 0                                                       | [600px light](lead-e1-600-light.png) · [600px dark](lead-e1-600-dark.png) · [phone](lead-e1-375-light.png) · [HTML](lead-e1.html) · [plain text](lead-e1.txt)                                         |
| E2, "Start your launch list now"                        | Day 4                                                       | [600px light](lead-e2-600-light.png) · [600px dark](lead-e2-600-dark.png) · [phone](lead-e2-375-light.png) · [HTML](lead-e2.html) · [plain text](lead-e2.txt)                                         |
| Sign-in reply, "Here’s how to get your code"            | When a lead writes that they want in                        | [600px light](lead-reply-600-light.png) · [600px dark](lead-reply-600-dark.png) · [phone](lead-reply-375-light.png) · [HTML](lead-reply.html) · [plain text](lead-reply.txt)                          |
| Missing link, "Your link is missing on (title)"         | Half an hour after we find no link under a video            | [600px light](link-fix-video-600-light.png) · [600px dark](link-fix-video-600-dark.png) · [phone](link-fix-video-375-light.png) · [HTML](link-fix-video.html) · [plain text](link-fix-video.txt)      |
| Missing link, "Nobody has used your link since (title)" | Half an hour after a stream without a viewer                | [600px light](link-fix-stream-600-light.png) · [600px dark](link-fix-stream-600-dark.png) · [phone](link-fix-stream-375-light.png) · [HTML](link-fix-stream.html) · [plain text](link-fix-stream.txt) |
| No sale, "We checked your links, and here’s a tip"      | A day after three streams or videos without a sale          | [600px light](no-sale-600-light.png) · [600px dark](no-sale-600-dark.png) · [phone](no-sale-375-light.png) · [HTML](no-sale.html) · [plain text](no-sale.txt)                                         |
| Series, "Your (game) series has brought you (money)"    | When a series that sold has stopped for two weeks or longer | [600px light](stall-sold-600-light.png) · [600px dark](stall-sold-600-dark.png) · [phone](stall-sold-375-light.png) · [HTML](stall-sold.html) · [plain text](stall-sold.txt)                          |
| Series, "Next up: (next game)?"                         | The same, without a sale to speak of                        | [600px light](stall-next-600-light.png) · [600px dark](stall-next-600-dark.png) · [phone](stall-next-375-light.png) · [HTML](stall-next.html) · [plain text](stall-next.txt)                          |

What to check before approving:

- **The promise.** E1 quotes the form the leads filled in, word for word: "We will reach out to you
  with a prospect of revenue from your streams." Change it if the form said something else.
- **The figures.** Every number is filled from the terms in force: 30% and "about $7.62 a copy" (the
  horror example in plan 5.4, with the card fee estimated at 4.9% + $0.27). The form date is the
  lead's own; the previews show Nov 12 as an example.
- **The sign-in reply.** It goes by itself, once per lead, to whoever answers that they want in or
  sends their channel. Until one is approved, those leads wait and an alert says so.
- **The missing-link emails.** A streamer gets one at most in 14 days, whatever it is about, and none
  if they have done anything since. The title is their own, and the text to paste is written by code,
  the same as on their dashboard. Until a wording is approved for videos, and another for streams, no
  such email goes: the text stays on the dashboard, and the recap after a stream will have it (M4.6).
- **The email after three streams without a sale.** It says how the links of the last three did, and
  has one tip. There are three drafts, a tip in each: approve those you agree with, and they take
  turns. A streamer gets it once.
- **The emails after a series.** The one with money speaks of what the ledger has for that game, less
  refunds and what is on hold; a streamer without a sale gets the other. Both suggest a game that the
  streamer has not shown yet, one that is on sale if there is any.
- **The signature.** "Alex" is an example. The approving founder's first name signs the email; a
  variant cannot be approved without one.
- **The wording.** Rewrites pass the same check as these drafts: no figure outside a slot such as
  `{{creator_share}}`, and no link but ours (plan 11.5). The console shows what it finds.

The pictures are made with `pnpm --filter @sp/web email-previews`. The HTML and plain text are
kept current by the email tests.
