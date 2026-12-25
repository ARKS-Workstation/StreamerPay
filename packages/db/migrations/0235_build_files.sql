-- The file that players get is the one that was checked (plan 6.5, 8.4; docs/db.md, "Downloads").
-- `hash_verified_at` (0071) says that a stored build was the right one when a worker read it. Whoever
-- has the key that writes to the bucket can still put another file in its place later, so the worker
-- goes on looking at the builds that players get, and these columns say what it saw.
ALTER TABLE releases
  -- The bucket's mark for the file that was read last, whatever it was. Another file has another one.
  ADD COLUMN file_tag text,
  ADD COLUMN file_written_at timestamptz,
  -- Which writing of the file was found to be the right one, in a bucket that keeps versions. Links
  -- are signed for this one, so a file that is put there later reaches nobody.
  ADD COLUMN file_version text,
  -- What is wrong with the file of a release that was verified: somebody has written there since and
  -- nobody has read it yet, it is gone, or it is another one. Without `file_version` to go by, nobody
  -- gets a link meanwhile.
  ADD COLUMN file_problem text CHECK (file_problem IN ('changed', 'missing', 'different')),
  ADD COLUMN file_problem_at timestamptz,
  ADD CONSTRAINT releases_file_problem CHECK ((file_problem IS NULL) = (file_problem_at IS NULL)),
  -- One that was never verified has `hash_failure` for that.
  ADD CONSTRAINT releases_file_verified
    CHECK (hash_verified_at IS NOT NULL OR (file_problem IS NULL AND file_version IS NULL));
