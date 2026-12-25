import { SiteLink } from '../chrome/site-link';
import { helpValue, helpValues } from '../lib/help';
import { CONTACT_PATH } from '../lib/paths';
import { AssistantOffer } from './assistant';
import styles from './help.module.css';

/**
 * The way on at the end of every help page: the AI assistant, unless the page has offered it
 * already, and a person.
 */
export function WriteToUs({ offered = false }: { offered?: boolean }) {
  return (
    <aside className={styles.person} aria-labelledby="write-to-us">
      <h2 id="write-to-us" className="t-h3">
        Didn’t find it?
      </h2>
      {offered ? null : (
        <AssistantOffer words="Our AI assistant can often answer right away, and look up your orders." />
      )}
      <p className="t-body">
        <SiteLink href={CONTACT_PATH}>Write to us</SiteLink>. A person reads it, and we aim to
        answer within {helpValue(helpValues(), 'support.answer')}.
      </p>
    </aside>
  );
}
