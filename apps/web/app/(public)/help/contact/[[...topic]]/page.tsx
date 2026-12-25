import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { ContactForm } from '../../../../../help-ui/contact-form';
import { ContactSignIn } from '../../../../../help-ui/contact-sign-in';
import { webSql } from '../../../../../lib/db';
import { emailSignInStart } from '../../../../../lib/email-sign-in';
import { joinProvider, oneParam } from '../../../../../lib/join';
import { privatePageMetadata } from '../../../../../lib/metadata';
import { contactPath } from '../../../../../lib/paths';
import { readerDateContext } from '../../../../../lib/reader';
import { webSealing } from '../../../../../lib/sealing';
import { currentSession } from '../../../../../lib/session';
import { signInProblem } from '../../../../../lib/sign-in';
import { contactView, topicOf } from '../../../../../lib/support';

export const metadata = privatePageMetadata('Contact support');

/**
 * `/help/contact` (plan 14.1, design 7.3 Contact support), with the topic in its path when a page
 * that leads here knows it, `?about=` the order or copy, and `?chat=` a conversation with the
 * assistant that a person is to go on with. Who writes comes first: it says which
 * games are theirs and where the answer goes.
 */
export default async function ContactSupportPage({
  params,
  searchParams,
}: {
  params: Promise<{ topic?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const topic = topicOf((await params).topic);
  if (topic === undefined) notFound();
  const query = await searchParams;
  const session = await currentSession(await headers());
  if (!session) {
    const what = signInProblem(oneParam(query.signin));
    const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
    return (
      <ContactSignIn
        start={await emailSignInStart(contactPath(topic), query)}
        problem={what && { what, provider }}
      />
    );
  }
  const [about, chat, sent] = [query.about, query.chat, query.sent].map(oneParam);
  const view = await contactView(
    { sql: webSql(), sealing: webSealing() },
    session.userId,
    {
      ...{ topic, again: oneParam(query.again) !== null },
      ...(about ? { about } : {}),
      ...(chat ? { chat } : {}),
      ...(sent ? { sent } : {}),
    },
    await readerDateContext(),
  );
  return <ContactForm view={view} />;
}
