-- M4.8 and M4.9: a series that came to a stop, and three streams without a sale (plan 11.4, T33, P24).

-- What a game calls its last chapter, for its founders to say (M3a.24). Null until its team has told
-- them: then only two streams or videos make a series.
ALTER TABLE games
  ADD COLUMN last_chapter text CHECK (last_chapter ~ '^[A-Za-z0-9_.-]{1,64}$');
--> statement-breakpoint
GRANT UPDATE (last_chapter) ON games TO sp_app;
--> statement-breakpoint

-- The first drafts of the emails (P25). A founder approves or rewrites them in the console (11.6),
-- and until one of a step is approved no such email goes. The three of the last step have a tip each.
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'stall_sold', 1, E'Your {{game}} series has brought you {{series_earnings}}',
  E'Next up could be {{next_game}}. Your link is ready.',
  E'Hi,\n\nYour streams and videos of {{game}} have brought you {{series_earnings}} so far, from {{series_sales}}. Viewers can still buy through your link.\n\nLooking for something new? Next up could be {{next_game}}. Your code works there too, and you get {{creator_share}} of each sale after sales tax and card fees.\n\nHere’s a text for your chat, with your link:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'stall_sold');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'stall_next', 1, E'Next up: {{next_game}}?',
  E'Your code works there too, and your link is ready.',
  E'Hi,\n\nYou’ve shown your viewers {{game}}. If you want something new, next up could be {{next_game}}.\n\nYour code works there too, and you get {{creator_share}} of each sale after sales tax and card fees.\n\nHere’s a text for your chat, with your link:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'stall_next');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'no_sale', 1, E'We checked your links, and here’s a tip',
  E'{{link_check}}',
  E'Hi,\n\n{{link_check}}\n\nA tip: pin your link in chat, and say your code out loud now and then. Whoever comes in late hasn’t heard it yet.\n\nHere’s a text to pin:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'no_sale' AND slot = 1);
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'no_sale', 2, E'A look at your links, and one thing to try',
  E'{{link_check}}',
  E'Hi,\n\n{{link_check}}\n\nOne thing to try: put your code in the title of your next stream. Everybody sees a title, and a code is easy to type in at the checkout.\n\nHere’s a text for your chat and your descriptions:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'no_sale' AND slot = 2);
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'no_sale', 3, E'How your links are doing',
  E'{{link_check}}',
  E'Hi,\n\n{{link_check}}\n\nOne thing that’s easy to miss: only the first lines of a description show before somebody opens it. Put your link at the very top, and in your About section too.\n\nHere’s a text for both:'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'no_sale' AND slot = 3);
