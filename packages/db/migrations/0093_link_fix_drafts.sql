-- The email about a missing link (M1b.34, plan 10.4 step 3): the first drafts of its wording, one for
-- a video and one for a stream (P25). A founder approves or rewrites them in the console (11.6).
-- Until one of a step is approved no such email goes, and its text waits for the recap.
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'missing_link_video', 1, E'Your link is missing on {{title}}',
  E'Paste it into the description, and sales from this video count for you.',
  E'Hi,\n\nWe looked at the description of {{title}} and found no working link with your code. A viewer who buys without your link or your code doesn’t count for you.\n\nAlready added it? Then you’re done, because we check again by ourselves.\n\nIf not, paste this at the top of the description:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'missing_link_video');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'missing_link_stream', 1, E'Nobody has used your link since {{title}}',
  E'Put it where your viewers see it before you go live again.',
  E'Hi,\n\nNobody has come through your link since {{title}} started. A viewer who buys without your link or your code doesn’t count for you.\n\nPaste this in your chat and your About section before your next stream:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'missing_link_stream');
