import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { ContactSignIn } from '../../../../help-ui/contact-sign-in';
import { assistantOpen } from '../../../../lib/assistant';
import { emailSignInStart } from '../../../../lib/email-sign-in';
import { HELP_PATH } from '../../../../lib/help';
import { joinProvider, oneParam } from '../../../../lib/join';
import { privatePageMetadata } from '../../../../lib/metadata';
import { ASK_PARAM, ASK_PATH, CONTACT_PATH } from '../../../../lib/paths';
import { currentSession } from '../../../../lib/session';
import { signInProblem } from '../../../../lib/sign-in';

export const metadata = privatePageMetadata('Ask the assistant');

/**
 * `/help/ask` (plan 14.1): who asks the assistant signs in here first, and it then opens over the
 * index of the help pages. While there is no assistant, a person answers.
 */
export default async function AskPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  if (!(await assistantOpen())) redirect(CONTACT_PATH);
  if (await currentSession(await headers())) redirect(`${HELP_PATH}?${ASK_PARAM}=1`);
  const what = signInProblem(oneParam(query.signin));
  const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
  return (
    <ContactSignIn
      to="ask"
      start={await emailSignInStart(ASK_PATH, query)}
      problem={what && { what, provider }}
    />
  );
}
