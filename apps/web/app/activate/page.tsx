import { headers } from 'next/headers';

import { Activation } from '../../activate-ui/activation';
import { SignInChoices, SignInStep } from '../../activate-ui/sign-in-step';
import { joinProvider, oneParam } from '../../lib/join';
import { readerDateContext } from '../../lib/reader';
import { currentSession } from '../../lib/session';
import { signInProblem } from '../../lib/sign-in';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * `/activate` (plan 8.2, 3.10, design 7.2, 7.3): whoever has a copy of a game types the code from
 * its screen, sees which device is asking, and approves it. The code is always typed: nothing in the
 * address fills it in, so a link that someone sends cannot get a device of theirs approved. A sign-in
 * that did not finish comes back here with `signin` saying why and `with` which platform.
 */
export default async function ActivatePage({ searchParams }: { searchParams: SearchParams }) {
  if (await currentSession(await headers())) {
    return <Activation signIn={<SignInChoices />} dates={await readerDateContext()} />;
  }
  const query = await searchParams;
  const what = signInProblem(oneParam(query.signin));
  const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
  return <SignInStep problem={what && { what, provider }} />;
}
