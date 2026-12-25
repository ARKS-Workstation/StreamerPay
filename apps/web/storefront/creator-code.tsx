import type { StoreLinks } from '@sp/domain';
import {
  Button,
  buttonClassName,
  TextField,
  type ButtonSize,
  type ButtonVariant,
} from '@sp/ui/components';

import { CODE_FIELD_ID, type PageCode } from '../lib/creator-code';
import styles from './game-page.module.css';

/** Design 7.2 Price block, "Unknown code". */
export const UNKNOWN_CODE = 'That code doesn’t exist. Check the spelling.';

/** A button that is a form of its own: it changes the code and comes back to `returnTo`. */
export function CodeButton({
  action,
  returnTo,
  variant = 'ghost',
  size = 'sm',
  children,
}: {
  action: string;
  returnTo: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  children: string;
}) {
  return (
    <form method="post" action={action} className={styles.codeButton} data-size={size}>
      <input type="hidden" name="returnTo" value={returnTo} />
      <Button type="submit" variant={variant} size={size}>
        {children}
      </Button>
    </form>
  );
}

/** The code that applies and what it takes off: "Code MAYA · 10% off". */
export function CodeOff({ code, off }: { code: string; off: string }) {
  return (
    <p className={`t-body-sm ${styles.codeChip}`}>
      Code <span className={styles.codeText}>{code}</span> · {off} off
    </p>
  );
}

/** What the page says about a code that its address brings and that is not the one applied. */
function Brought({
  slug,
  code,
  links,
}: {
  slug: string;
  code: PageCode & { brought: NonNullable<PageCode['brought']> };
  links: StoreLinks;
}) {
  const { applied, brought } = code;
  if (!brought.usable) {
    // Without a code of one's own the field says it (UNKNOWN_CODE).
    return applied ? (
      <p className={`t-body-sm ${styles.brought}`} data-code-note="unknown">
        {brought.by === 'link' ? 'The code in this link' : 'That code'} doesn’t exist. Code{' '}
        {applied.code} still applies.
      </p>
    ) : null;
  }
  const { link } = brought;
  return (
    <div className={styles.brought} data-code-note="other">
      <p className="t-body-sm">
        This link has code {link.code}
        {applied ? `. Yours is still ${applied.code}.` : '.'}
      </p>
      <CodeButton action={links.removeCode} returnTo={links.game(slug, link)}>
        {applied ? `Use ${link.code} instead` : `Use code ${link.code}`}
      </CodeButton>
    </div>
  );
}

/**
 * The creator code in the price block (design 7.2, plan 6.1 step 1): applied, a chip with the code
 * and what it takes off, and "Remove code"; otherwise "Have a creator code?", which opens a field.
 * While a code applies there is no field, so a coupon extension has nothing to fill in (T11).
 * Everything is a plain form or a native disclosure, and works without JavaScript.
 */
export function CreatorCode({
  slug,
  code,
  off,
  links,
}: {
  slug: string;
  code: PageCode;
  /** What a code takes off the price: "10%". */
  off: string;
  links: StoreLinks;
}) {
  const { applied, brought } = code;
  const page = links.game(slug);
  const wrong = brought && !brought.usable ? brought.written : null;
  return (
    <div className={styles.code} data-creator-code={applied?.code ?? ''}>
      {applied ? (
        <div className={styles.codeRow}>
          <CodeOff code={applied.code} off={off} />
          <CodeButton action={links.removeCode} returnTo={page}>
            Remove code
          </CodeButton>
        </div>
      ) : (
        <details className={styles.haveCode} open={wrong !== null}>
          <summary
            className={buttonClassName('ghost', 'sm', {
              className: styles.haveCodeSummary,
            })}
          >
            Have a creator code?
          </summary>
          <form method="post" action={links.applyCode} className={styles.codeForm}>
            <input type="hidden" name="returnTo" value={page} />
            <TextField
              id={CODE_FIELD_ID}
              label="Creator code"
              name="code"
              defaultValue={wrong ?? undefined}
              error={wrong === null ? undefined : UNKNOWN_CODE}
              required
              maxLength={40}
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              action={<Button type="submit">Apply</Button>}
            />
          </form>
        </details>
      )}
      {brought ? <Brought slug={slug} code={{ applied, brought }} links={links} /> : null}
    </div>
  );
}
