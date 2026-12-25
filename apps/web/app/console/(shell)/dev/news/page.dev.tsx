import type { AccountNews } from '@sp/db';
import { policyNotice, transferNotice } from '@sp/emails';

import styles from '../../../../../console-ui/console.module.css';
import { PolicyView, TransferView } from '../../../../../console-ui/news-view';
import type { PolicyStand } from '../../../../../lib/account-news';
import { consoleMoment } from '../../../../../lib/leads';
import { readerDateContext } from '../../../../../lib/reader';
import { TERMS_WORDS_MAX } from '../../../../../lib/terms-notice';

const origin = 'https://streamerpay.example';
const by = {
  ...{ announcedAt: new Date('2026-06-24T09:30:00Z'), announcedBy: 'owner@example.test' },
  smallFix: false,
};

const EARLIER: AccountNews[] = [
  {
    ...{ ...by, id: 'small', version: '1.2', game: null, startsOn: '2026-08-20', smallFix: true },
    ...{ subject: null, body: null, told: 0, left: 0 },
  },
  {
    ...{ ...by, id: 'first', version: '1.1', game: null, startsOn: '2026-08-01' },
    ...policyNotice({
      startsOn: new Date('2026-08-01T00:00:00Z'),
      whatIsNew: 'We keep crash reports for 90 days instead of 30.',
      why: 'Some faults show up only after weeks.',
      origin,
    }),
    ...{ told: 12, left: 29 },
  },
];

const STANDS = {
  ready: { state: 'ready', version: '1.3', startsOn: '2026-12-01', people: 41 },
  late: { state: 'late', version: '1.3', startsOn: '2026-10-20' },
} as const satisfies Record<string, PolicyStand>;

const GAMES = [
  { slug: 'horror', title: 'Horror game' },
  { slug: 'cozy', title: 'Cozy platformer' },
];

const MOVED: AccountNews = {
  ...{ ...by, id: 'moved', version: null, game: 'Cozy platformer', startsOn: '2026-08-01' },
  ...transferNotice({
    ...{ game: 'Cozy platformer', company: 'Night Shift Games AB', words: '', origin },
    startsOn: new Date('2026-08-01T00:00:00Z'),
  }),
  ...{ told: 38, left: 0 },
};

/**
 * What everybody with an account hears, while there is something to announce (development only, `?state=`):
 * the policy in the repository is a draft until the owners' lawyer has approved it.
 */
export default async function NewsPreview({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { state } = await searchParams;
  const shared = { max: TERMS_WORDS_MAX, when: consoleMoment(await readerDateContext()) };
  return (
    <div className={styles.page}>
      {state === 'transfer' ? (
        <TransferView {...shared} games={GAMES} news={[MOVED]} />
      ) : (
        <PolicyView
          {...shared}
          stand={state === 'late' ? STANDS.late : STANDS.ready}
          news={EARLIER}
        />
      )}
    </div>
  );
}
