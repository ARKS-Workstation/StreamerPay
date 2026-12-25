-- M2 review: three wrong tries end a sign-in code, and no longer five (0170). Tries used to be counted
-- by address as well, so a stranger who guessed at a code of their own used up those of its owner.
-- They count by code alone now, and an address gets no more than five codes in a quarter of an hour.
-- A code that had more tries before this is spent, and is deleted within a day.
CREATE OR REPLACE FUNCTION sign_in_codes_spent() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.used_at IS NOT NULL OR NEW.wrong_tries < OLD.wrong_tries
      OR (NEW.used_at IS NOT NULL AND OLD.wrong_tries >= 3) THEN
    RAISE EXCEPTION 'a sign-in code works once, and three wrong tries end it' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
