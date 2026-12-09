/**
 * Where each platform's sign-in happens (plan 9.1): the OAuth hosts a `/join` press ends at. The
 * page's CSP lets its form go on to these (form-action is checked on every redirect of a form's
 * submission), and nowhere else. No imports: the proxy reads it.
 */
export const SIGN_IN_ORIGINS = {
  twitch: 'https://id.twitch.tv',
  google: 'https://accounts.google.com',
} as const;

/** The page whose sign-in buttons post a form (`JOIN_PATH` in @sp/domain). */
export const SIGN_IN_FORM_PATH = '/join';
