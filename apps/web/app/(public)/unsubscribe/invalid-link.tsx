import { ButtonLink } from '@sp/ui/components';

import styles from './unsubscribe.module.css';

/** A link that is not one of ours, or was cut short (design 7.3, 9.3: what happened, the way on). */
export function InvalidLink() {
  return (
    <div className={styles.column} data-unsubscribe="invalid">
      <div className={styles.intro}>
        <h1 className="t-h2">This link doesn&rsquo;t work.</h1>
        <p className={`t-body-lg ${styles.muted}`}>
          It may have been cut short. Open the unsubscribe link in our newest email to you, or
          contact us and we&rsquo;ll stop the mail.
        </p>
      </div>
      <div>
        <ButtonLink href="/contact" variant="secondary">
          Contact us
        </ButtonLink>
      </div>
    </div>
  );
}
