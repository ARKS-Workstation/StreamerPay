import type { TermsAnnouncement } from '@sp/db';
import { termsNotice } from '@sp/emails';

import { ruleChoices } from '../../../../../chrome/terms-copy';
import styles from '../../../../../console-ui/console.module.css';
import { TermsView } from '../../../../../console-ui/terms-view';
import { consoleMoment } from '../../../../../lib/leads';
import { readerDateContext } from '../../../../../lib/reader';
import { TERMS_WORDS_MAX, type TermsStand } from '../../../../../lib/terms-notice';

const EARLIER: TermsAnnouncement = {
  version: '1.1',
  startsOn: '2026-08-01',
  rule: 'usual',
  ...termsNotice({
    startsOn: new Date('2026-08-01T00:00:00Z'),
    whatIsNew: 'You can download your sales as a spreadsheet.',
    why: 'Many of you asked for it.',
    sooner: null,
    origin: 'https://streamerpay.example',
  }),
  announcedAt: new Date('2026-06-24T09:30:00Z'),
  announcedBy: 'owner@example.test',
  told: 38,
  left: 0,
};

const STANDS = {
  // Announced on October 2: time enough for an ordinary change, not for a lower rate.
  ready: { state: 'ready', version: '1.2', startsOn: '2026-12-01', creators: 41 },
  announced: {
    state: 'announced',
    version: '1.2',
    startsOn: '2026-12-01',
    told: 12,
    left: 29,
    textStartsOn: '2026-12-01',
  },
} as const satisfies Record<string, TermsStand>;

/**
 * New Creator Terms while there are any (development only, `?state=`): the text in the repository
 * is a draft until the owners' lawyer has approved it, so the page itself has nothing to announce.
 */
export default async function TermsPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { state } = await searchParams;
  const stand = state === 'announced' ? STANDS.announced : STANDS.ready;
  const now = new Date('2026-10-02T10:00:00Z');
  const announced: TermsAnnouncement[] =
    stand.state === 'announced'
      ? [
          {
            ...EARLIER,
            ...stand,
            ...termsNotice({
              startsOn: new Date(`${stand.startsOn}T00:00:00Z`),
              whatIsNew: 'We say more clearly what happens to your code when you change its name.',
              why: 'Some of you asked us what it means.',
              sooner: null,
              origin: 'https://streamerpay.example',
            }),
            announcedAt: now,
          },
          EARLIER,
        ]
      : [EARLIER];
  return (
    <div className={styles.page}>
      <TermsView
        stand={stand}
        rules={ruleChoices(stand.startsOn, now)}
        max={TERMS_WORDS_MAX}
        announced={announced}
        when={consoleMoment(await readerDateContext())}
      />
    </div>
  );
}
