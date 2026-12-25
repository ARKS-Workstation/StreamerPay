import { ACTIVATE_PATH } from '@sp/domain';
import { headers } from 'next/headers';

import { Activation } from '../../activate-ui/activation';
import { SignInStep, StreamerSignIn } from '../../activate-ui/sign-in-step';
import { emailSignInStart } from '../../lib/email-sign-in';
import { joinProvider, oneParam } from '../../lib/join';
import { readerDateContext } from '../../lib/reader';
import { currentSession } from '../../lib/session';
import { signInProblem } from '../../lib/sign-in';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * `/activate` (plan 8.2, 3.10, design 7.2, 7.3): whoever has a copy of a game types the code from
 * its screen, sees which device is asking, and approves it. The code is always typed: nothing in the
 * address fills it in, so a link that someone sends cannot get a device of theirs approved. Who they
 * are comes first: a buyer signs in with the address they bought the game with (6.1 step 2). A
 * sign-in with a platform that did not finish comes back here with `signin` saying why and `with`
 * which platform.
 */
export default async function ActivatePage({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const start = await emailSignInStart(ACTIVATE_PATH, query);
  if (await currentSession(await headers())) {
    return (
      <Activation signIn={start} otherWays={<StreamerSignIn />} dates={await readerDateContext()} />
    );
  }
  const what = signInProblem(oneParam(query.signin));
  const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
  return <SignInStep start={start} problem={what && { what, provider }} />;
}
