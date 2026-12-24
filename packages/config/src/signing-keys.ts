// `with` is for Node's own loader, which Playwright uses. The other tools need no such hint.
import keys from '../signing-keys.json' with { type: 'json' };

/**
 * The public halves of the company's release and licence keys (plan 8.3, 8.4), each with its key ID:
 * what the games ship with, and what the services check signatures against. The key ceremony
 * (docs/key-ceremony.md) fills it, and `readPublicKeys` in `@sp/domain` reads it. Until then it is
 * empty, and nothing signed is accepted.
 */
export const SIGNING_PUBLIC_KEYS: unknown = keys;
