# Lead email drafts, for the founders

E1, E2 (plan 11.2) and the sign-in reply (11.3) as a lead gets them. All are drafts: nothing is sent
until a founder approves them in the console (M1a.16, M1a.17), and a founder can rewrite them there.

| Email                                        | When                                 | Previews                                                                                                                                                                     |
| -------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1, "About the revenue from your streams"    | Day 0                                | [600px light](lead-e1-600-light.png) · [600px dark](lead-e1-600-dark.png) · [phone](lead-e1-375-light.png) · [HTML](lead-e1.html) · [plain text](lead-e1.txt)                |
| E2, "Start your launch list now"             | Day 4                                | [600px light](lead-e2-600-light.png) · [600px dark](lead-e2-600-dark.png) · [phone](lead-e2-375-light.png) · [HTML](lead-e2.html) · [plain text](lead-e2.txt)                |
| Sign-in reply, "Here’s how to get your code" | When a lead writes that they want in | [600px light](lead-reply-600-light.png) · [600px dark](lead-reply-600-dark.png) · [phone](lead-reply-375-light.png) · [HTML](lead-reply.html) · [plain text](lead-reply.txt) |

What to check before approving:

- **The promise.** E1 quotes the form the leads filled in, word for word: "We will reach out to you
  with a prospect of revenue from your streams." Change it if the form said something else.
- **The figures.** Every number is filled from the terms in force: 30% and "about $7.62 a copy" (the
  horror example in plan 5.4, with the card fee estimated at 4.9% + $0.27). The form date is the
  lead's own; the previews show Nov 12 as an example.
- **The sign-in reply.** It goes by itself, once per lead, to whoever answers that they want in or
  sends their channel. Until one is approved, those leads wait and an alert says so.
- **The signature.** "Alex" is an example. The approving founder's first name signs the email; a
  variant cannot be approved without one.
- **The wording.** Rewrites pass the same check as these drafts: no figure outside a slot such as
  `{{creator_share}}`, and no link but ours (plan 11.5). The console shows what it finds.

The pictures are made with `pnpm --filter @sp/web email-previews`. The HTML and plain text are
kept current by the email tests.
