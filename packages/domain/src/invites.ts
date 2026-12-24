import { JOIN_PATH } from './lead-token';

/** What names the inviter in an invite link (plan 12.1, T49): `/join?ref=MAYA`. */
export const REF_PARAM = 'ref';

/** The link a streamer invites another one with, by their code. */
export const invitePath = (code: string): string =>
  `${JOIN_PATH}?${REF_PARAM}=${encodeURIComponent(code)}`;
