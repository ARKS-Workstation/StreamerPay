import { CONFIRM_LINK_SECONDS, NOTICE_DAYS } from '@sp/config';
import { payoutDetails, type DetailsLinkState, type ShownDetails } from '@sp/db';
import { JOIN_PATH, PAYOUT_DETAILS_PATH } from '@sp/domain';
import { Banner, Button, ButtonLink, PrivateText } from '@sp/ui/components';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { SignInChoices } from '../../../../activate-ui/sign-in-step';
import { DetailsShown } from '../../../../dashboard-ui/details-shown';
import { PayoutDetailsForm } from '../../../../dashboard-ui/payout-details-form';
import { PayoutDetailsStep } from '../../../../dashboard-ui/payout-details-step';
import {
  CHANGE_HOLDS,
  maskedName,
  PayoutUnderWay,
} from '../../../../dashboard-ui/payout-details-summary';
import { StepColumn, type StepColumnProps } from '../../../../dashboard-ui/step-column';
import { countryName } from '../../../../lib/countries';
import { currentCreator } from '../../../../lib/creator';
import { dashboardCreator, dashboardFrame, hidePrivate } from '../../../../lib/dashboard-viewer';
import { webSql } from '../../../../lib/db';
import { DASHBOARD_PATH, joinProvider, oneParam } from '../../../../lib/join';
import { LEGAL_PLACES } from '../../../../lib/legal';
import { privatePageMetadata } from '../../../../lib/metadata';
import {
  openedDetailsLink,
  PAYOUT_DETAILS_CONFIRM_PATH,
  payoutCountries,
} from '../../../../lib/payout-details';
import { webSealing } from '../../../../lib/sealing';
import { currentSession, isFreshSignIn } from '../../../../lib/session';
import { signInProblem, signInProblemText } from '../../../../lib/sign-in';

export const metadata = privatePageMetadata('Payout details');

const SETTINGS_PATH = '/dashboard/settings';
const LINK_HOURS = CONFIRM_LINK_SECONDS / 3600;

type Query = Record<string, string | string[] | undefined>;

/** One state of the page: what is so, what it means, and what to do next. */
const Column = ({ state, ...rest }: { state: string } & StepColumnProps) => (
  <div data-payout-details-page={state}>
    <StepColumn {...rest} />
  </div>
);

/** What each state of a link says, but for the one that waits for a press, and the one it leads to. */
const LINK_TEXTS: Record<
  Exclude<DetailsLinkState, 'waiting' | 'done'>,
  { title: string; intro: string; action: { href: string; label: string } }
> = {
  refused: {
    title: 'We couldn’t pay to this account.',
    intro:
      'This link was used, and the bank sent a payout to this account back since. Give us the right details.',
    action: { href: PAYOUT_DETAILS_PATH, label: 'Enter them again' },
  },
  outdated: {
    title: 'You have changed your bank details since.',
    intro:
      'This link was used, and other details count by now. Settings shows the account we pay to.',
    action: { href: SETTINGS_PATH, label: 'Go to Settings' },
  },
  expired: {
    title: 'This link has expired.',
    intro: `It worked for ${LINK_HOURS} hours, and nothing has changed. Enter the new details again and we’ll send another.`,
    action: { href: PAYOUT_DETAILS_PATH, label: 'Enter them again' },
  },
  replaced: {
    title: 'This link has been replaced.',
    intro:
      'Other bank details were entered after it. If you entered them, open the link in our newest email. If you didn’t, leave that link alone and reply to the email right away.',
    action: { href: SETTINGS_PATH, label: 'Go to Settings' },
  },
  other_account: {
    title: 'This link is for another account.',
    intro: 'Sign in to the account you asked from, then open the link again.',
    action: { href: JOIN_PATH, label: 'Sign in to that account' },
  },
};

/** An account by the end of its number, in mono as every code (design 4.1, 7.3). */
const endingOf = (ending: string) => <span className="t-mono">•••• {ending}</span>;
const inWords = ({ name, country, ending }: ShownDetails) => (
  <>
    {name}, {countryName(country)}, {endingOf(ending)}
  </>
);
/** Those that count now: enough to compare, and no name for somebody who should not be here. */
const before = (details: ShownDetails) => inWords({ ...details, name: maskedName(details.name) });

/** The page behind the link in our email: opening it changes nothing, its button does. */
async function FromLink({ token }: { token: string }) {
  const creator = await currentCreator(await headers());
  if (!creator) {
    return (
      <Column
        state="signed_out"
        title="Sign in to finish"
        intro="Sign in to the account you asked from, then open the link in our email again."
      >
        <p>
          <ButtonLink variant="primary" href={JOIN_PATH}>
            Sign in
          </ButtonLink>
        </p>
      </Column>
    );
  }
  const [link, hide] = await Promise.all([
    openedDetailsLink(token, creator.creatorId),
    hidePrivate(),
  ]);
  if (!link) {
    return (
      <Column
        state="invalid"
        title="This link doesn’t work."
        intro="It may have been cut short. Open it again from our email."
      >
        <p>
          <ButtonLink href={SETTINGS_PATH}>Go to Settings</ButtonLink>
        </p>
      </Column>
    );
  }
  const { state, first, details, current, sameAccount, underWay } = link;
  const onItsWay = underWay ? (
    <p className="t-body" data-payout-details="under-way">
      <PayoutUnderWay
        ending={<PrivateText value={hide(endingOf(underWay))} label="The account before" />}
      />
    </p>
  ) : null;
  if (state === 'waiting' && details) {
    return (
      <Column
        state={state}
        title="Use this account?"
        intro={
          first
            ? 'Your payouts go to it from now on.'
            : `Your payouts go to it from now on. To protect you, your next one waits ${NOTICE_DAYS.bankChange} days.`
        }
      >
        <DetailsShown
          rows={[
            { label: first ? 'Account' : 'New', value: hide(inWords(details)) },
            ...(current ? [{ label: 'Now', value: hide(before(current)) }] : []),
          ]}
        />
        {current ? (
          <p className="t-body" data-same-account={sameAccount}>
            {sameAccount
              ? 'It’s the account we pay to now. Only the name, the country or the bank branch changes.'
              : 'It’s another account than the one we pay to now.'}
          </p>
        ) : null}
        {onItsWay}
        <p className="t-body">
          If you didn’t enter these details, don’t go on. Reply to our email right away.
        </p>
        <form method="post" action={PAYOUT_DETAILS_CONFIRM_PATH}>
          <input type="hidden" name="t" value={token} />
          <Button type="submit" variant="primary">
            Use this account
          </Button>
        </form>
      </Column>
    );
  }
  if (state === 'done' && details) {
    return (
      <Column
        state={state}
        title={first ? 'Your bank details are set.' : 'Your new bank details are set.'}
        done
        intro={
          <>
            Your payouts go to{' '}
            <PrivateText value={hide(endingOf(details.ending))} label="Your account" /> from now on.
            {first
              ? null
              : ` We hold the next one for ${NOTICE_DAYS.bankChange} days after a change.`}
          </>
        }
      >
        {onItsWay}
        <p>
          <ButtonLink href={DASHBOARD_PATH}>Open your dashboard</ButtonLink>
        </p>
      </Column>
    );
  }
  // Those two have details, so this is for the types alone.
  if (state === 'waiting' || state === 'done') throw new Error('a link without its details');
  const { title, intro, action } = LINK_TEXTS[state];
  return (
    <Column state={state} title={title} intro={intro}>
      <p>
        <ButtonLink href={action.href}>{action.label}</ButtonLink>
      </p>
    </Column>
  );
}

/**
 * Dashboard, the bank account that somebody is paid to (plan 7.4; design 7.3; Creator Terms 16). It asks
 * for a sign-in of a moment ago first, since it decides where their money goes. Then we email a link,
 * which leads back here (`t`): a change needs it, and first details count sooner with it. A sign-in that
 * did not finish comes back with `signin` saying why. Streamer-safe mode hides all of it, and what
 * somebody had typed is there again when it goes off.
 */
export default async function PayoutDetailsPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const token = oneParam(query.t);
  if (token) return <FromLink token={token} />;

  const creator = await dashboardCreator();
  const now = new Date();
  const [{ settings }, { asked, current }, session] = await Promise.all([
    dashboardFrame(),
    payoutDetails(webSql(), webSealing(), creator.creatorId, now),
    headers().then((all) => currentSession(all)),
  ]);
  // Before there is anything to pay out, Settings has no such part either.
  if (!asked) redirect(SETTINGS_PATH);
  if (settings.streamerSafe) {
    // In the form's own place, so that one which is open stays, and hides itself.
    return (
      <PayoutDetailsStep
        fresh={false}
        ask={null}
        signIn={
          <Column
            state="hidden"
            title="Payout details"
            intro="Streamer-safe mode hides them. Turn it off to go on."
          >
            <p>
              <ButtonLink href={SETTINGS_PATH}>Go to Settings</ButtonLink>
            </p>
          </Column>
        }
      />
    );
  }
  // First ones that nobody has confirmed yet are given once more without a wait after it.
  const changes = current !== null && current.state !== 'unconfirmed';
  const title = changes ? 'Change your bank details' : 'Add your bank details';
  const account = current && <PrivateText value={endingOf(current.ending)} label="Your account" />;
  const fresh = session !== null && isFreshSignIn(session, now);
  const what = signInProblem(oneParam(query.signin));
  const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
  // One place in the page for both, so that a form that is open stays when the sign-in gets old.
  return (
    <PayoutDetailsStep
      fresh={fresh}
      ask={
        fresh ? (
          <Column
            state="ask"
            title={title}
            intro={
              changes ? (
                <>
                  {current.state === 'returned' ? (
                    <>We couldn’t pay to {account}. </>
                  ) : (
                    <>Your payouts go to {account} now. </>
                  )}
                  {CHANGE_HOLDS}
                </>
              ) : (
                <>
                  We pay you by bank transfer, to an account of your own. We also use these details
                  to check who we pay, and against fraud. The{' '}
                  <Link href={LEGAL_PLACES.privacy.path}>Privacy Policy</Link> says how.
                </>
              )
            }
          >
            <PayoutDetailsForm
              countries={payoutCountries()}
              startIn={current && current.country}
              linkHours={LINK_HOURS}
              holdDays={NOTICE_DAYS.bankChange}
              settingsPath={SETTINGS_PATH}
            />
          </Column>
        ) : null
      }
      signIn={
        <Column
          state="sign_in"
          title={title}
          intro="First, sign in again: this decides where your money goes, so we make sure it’s you."
        >
          {what ? (
            <Banner inColumn level="warning" message={signInProblemText(what, provider)} />
          ) : null}
          <SignInChoices back="payout_details" />
        </Column>
      }
    />
  );
}
