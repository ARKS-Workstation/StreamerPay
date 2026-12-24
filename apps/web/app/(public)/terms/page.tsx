import type { Metadata } from 'next';
import Link from 'next/link';

import { versionLine } from '../../../legal-ui/legal-text';
import styles from '../../../legal-ui/legal.module.css';
import { LEGAL_PLACES, legalTexts, POLICIES } from '../../../lib/legal';

export const metadata: Metadata = {
  title: 'Terms and policies · StreamerPay',
  description: 'The terms for streamers and buyers, the refund policy and the privacy policy.',
  alternates: { canonical: '/terms' },
};

/** `/terms`, where the footer's Terms link goes: every text, with its version and date. */
export default function TermsPage() {
  const documents = legalTexts();
  return (
    <div className={styles.page}>
      <h1 className="t-h1">Terms and policies</h1>
      <ul className={styles.index}>
        {POLICIES.map((name) => (
          <li key={name}>
            <h2 className="t-h3">
              <Link href={LEGAL_PLACES[name].path} className="sp-tap">
                {documents[name].title}
              </Link>
            </h2>
            <p className="t-body">{documents[name].summary}</p>
            <p className={`t-body-sm ${styles.muted}`}>
              {documents[name].status === 'draft' ? 'Draft · ' : ''}
              {versionLine(documents[name])}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
