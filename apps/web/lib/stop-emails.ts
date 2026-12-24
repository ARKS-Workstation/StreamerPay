import { stopEmails, StopEmailsError, type StoppedEmails, type SuppressionReason } from '@sp/db';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';

/** Why nothing at all goes to an address, receipts included. */
const NOTHING_GOES: Readonly<Record<Exclude<SuppressionReason, 'unsubscribe'>, string>> = {
  bounce: 'an email to it bounced',
  complaint: 'they reported one as spam',
  manual: 'one of us blocked it',
};

/** What happened, for the founder who asked. */
function inWords({ email, who, because, changed, others }: StoppedEmails): string {
  const too =
    others === 0
      ? ''
      : others === 1
        ? ' The other address we have for them is stopped too.'
        : ` The ${others} other addresses we have for them are stopped too.`;
  if (because !== 'unsubscribe') {
    return `Nothing goes to ${email} at all, not even receipts: ${NOTHING_GOES[because]}.${too}`;
  }
  if (!changed) return `${email} was stopped already. Nothing changed.`;
  if (!who) return `${email} is stopped, but we don’t know that address. Check the spelling.`;
  return `Stopped. ${email} gets no more invitations, news, tips or recaps.${too}`;
}

/**
 * POST `{ email, reason }`: stops emails to an address for somebody who asked a founder to (plan
 * 3.7, 11.1). Founders only, audited (`stopEmails` in `@sp/db`). Answers with what happened, in
 * words.
 */
export function stopEmailsRoute(getDeps: () => ConsoleDeps = webConsoleDeps) {
  return (request: Request): Promise<Response> =>
    withConsole<object>(async (_request, _context, { founder }) => {
      const { sql, clock = () => new Date() } = getDeps();
      const body = await parse(
        request,
        z.object({ email: z.string().max(320), reason: plainText(500) }),
      );
      if (!body.ok) return body.response;
      const by = { founderId: founder.userId, reason: body.value.reason, now: clock() };
      try {
        const message = inWords(await stopEmails(sql, body.value.email, by));
        return Response.json({ message }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        if (!(error instanceof StopEmailsError)) throw error;
        return errorResponse(request, 422, error.code, error.message);
      }
    }, getDeps)(request, {});
}
