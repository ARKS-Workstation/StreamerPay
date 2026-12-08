import { emailSamples, renderEmail } from '@sp/emails';
import { headers } from 'next/headers';

import styles from './emails.module.css';

/**
 * Every email template (design 10), as a mail client at 600px and a phone at 375px would show it,
 * with each sample's plain-text part. Development only: not part of production builds.
 */
export default async function EmailPreviews() {
  const host = (await headers()).get('host') ?? 'localhost:3000';
  const samples = await Promise.all(
    emailSamples(`http://${host}`).map(async (sample) => ({
      ...sample,
      ...(await renderEmail(sample.element)),
    })),
  );
  return (
    <main className={styles.page}>
      <h1 className="t-h2">Emails</h1>
      <p className="t-body">
        Each template in its light form; a client that honours the dark scheme swaps to the dark
        tokens. Open one on its own to check it in a mail-sized window.
      </p>
      {samples.map((sample) => (
        <section
          key={sample.name}
          className={styles.sample}
          aria-labelledby={`email-${sample.name}`}
        >
          <h2 className="t-h4" id={`email-${sample.name}`}>
            <a href={`/dev/emails/${sample.name}`}>{sample.name}</a>
          </h2>
          <p className="t-body-sm">{sample.description}</p>
          <div className={styles.frames}>
            <iframe
              title={`${sample.name} at 600px`}
              srcDoc={sample.html}
              className={styles.wide}
              sandbox=""
            />
            <iframe
              title={`${sample.name} at 375px`}
              srcDoc={sample.html}
              className={styles.narrow}
              sandbox=""
            />
            <pre className={`t-mono-sm ${styles.text}`}>{sample.text}</pre>
          </div>
        </section>
      ))}
    </main>
  );
}
