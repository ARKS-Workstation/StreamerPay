-- M1a.16: a signing founder's first name may have any Latin letter, accents included (Björn,
-- Åsa, Zoë). 0026 used [[:alpha:]], which a database in the C locale reads as A-Z only; these
-- ranges (Basic Latin, Latin-1 and Latin Extended-A) mean the same in every locale, and match the
-- console's own check.
ALTER TABLE message_variants DROP CONSTRAINT message_variants_signature_check;
--> statement-breakpoint
ALTER TABLE message_variants ADD CONSTRAINT message_variants_signature_check CHECK (
  signature ~ '^[A-Za-zÀ-ÖØ-öø-ž][A-Za-zÀ-ÖØ-öø-ž .''-]{0,39}$'
);
