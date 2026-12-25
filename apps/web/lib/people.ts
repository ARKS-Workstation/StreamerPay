import {
  addressMail,
  deleteForBuyer,
  DeletionError,
  findPeople,
  StopEmailsError,
  unblockAddress,
  type FoundPerson,
} from '@sp/db';
import { canonicalEmail, isEmailSyntaxOk } from '@sp/domain';
import type { DateContext } from '@sp/ui/format';
import { z } from 'zod';

import { mailWords } from '../chrome/lead-copy';
import {
  DELETION_PROBLEMS,
  personKind,
  unblockedWords,
  unblockWords,
} from '../chrome/person-copy';
import type { AddressFound, PersonRow } from '../console-ui/person-finder';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';
import { consoleMoment } from './leads';
import { readerDateContext } from './reader';

/** The name that somebody goes by here: a creator's is their handle. */
export const personName = ({ kind, name }: Pick<FoundPerson, 'kind' | 'name'>): string =>
  name === null ? '' : kind === 'creator' ? `@${name}` : name;

/** The most people one search shows. */
export const PEOPLE_FOUND = 20;

const answer = (body: object) => Response.json(body, { headers: { 'Cache-Control': 'no-store' } });

export function peopleRoutes(
  getDeps: () => ConsoleDeps & { dates: () => Promise<DateContext> } = () => ({
    ...webConsoleDeps(),
    dates: readerDateContext,
  }),
) {
  const now = () => (getDeps().clock ?? (() => new Date()))();
  return {
    /**
     * POST `{ find }`: whoever has what a founder typed in an address, a name, a handle, a code or
     * a channel (plan 14.2). For an address that nobody has any more it says what still goes there:
     * a block outlives the person, who may write to us from another address (Privacy Policy 17.5).
     * A POST, so that no address stands in a link, a browser's history or a server's log.
     */
    find: (request: Request): Promise<Response> =>
      withConsole<object>(async () => {
        const { sql, dates } = getDeps();
        const body = await parse(request, z.object({ find: plainText(200) }));
        if (!body.ok) return body.response;
        const typed = body.value.find;
        const [found, reading] = await Promise.all([
          findPeople(sql, typed, PEOPLE_FOUND + 1),
          dates(),
        ]);
        const when = consoleMoment(reading);
        const people = found.slice(0, PEOPLE_FOUND).map((person): PersonRow => ({
          id: person.id,
          email: person.email ?? '',
          name: personName(person),
          what: personKind(person),
          since: when(person.since),
        }));
        let address: AddressFound | null = null;
        if (isEmailSyntaxOk(typed) && !found.some(({ exact }) => exact)) {
          const mail = await addressMail(sql, canonicalEmail(typed), now());
          // Nothing is known of an address that nobody has and that is not stopped.
          if (mail.stopped !== null) {
            address = { email: mail.email, words: mailWords(mail), unblock: unblockWords(mail) };
          }
        }
        return answer({ people, more: found.length > PEOPLE_FOUND, address });
      }, getDeps)(request, {}),

    /**
     * POST `{ email, reason }`: lets emails to an address through again after a bounce, a complaint
     * or a founder's own block, for somebody who asked from another address, once a founder knows
     * that it is theirs. Founders only, audited (`unblockAddress` in `@sp/db`). Answers with what
     * happened, in words.
     */
    unblock: (request: Request): Promise<Response> =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const body = await parse(
          request,
          z.object({ email: z.string().max(320), reason: plainText(500) }),
        );
        if (!body.ok) return body.response;
        const by = { founderId: founder.userId, reason: body.value.reason, now: now() };
        try {
          const { email, lifted } = await unblockAddress(getDeps().sql, body.value.email, by);
          return answer({ message: unblockedWords(email, lifted) });
        } catch (error) {
          if (!(error instanceof StopEmailsError)) throw error;
          return errorResponse(request, 422, error.code, error.message);
        }
      }, getDeps)(request, {}),

    /**
     * POST `{ cause, reason }`: deletes the account of a buyer who asked us to, or for misuse, once
     * no game that they paid for is lost with it (Buyer Terms 18.4, 18.9; policy 22.2). Founders only,
     * audited (`deleteForBuyer` in `@sp/db`).
     */
    remove: (request: Request, userId: string): Promise<Response> =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const body = await parse(
          request,
          z.object({ cause: z.enum(['asked', 'misuse']), reason: plainText(500) }),
        );
        if (!body.ok) return body.response;
        try {
          const change = { ...body.value, userId, founderId: founder.userId, now: now() };
          await deleteForBuyer(getDeps().sql, change);
          return answer({});
        } catch (error) {
          if (!(error instanceof DeletionError)) throw error;
          const { status, message } = DELETION_PROBLEMS[error.code];
          return errorResponse(request, status, error.code, message(error.titles));
        }
      }, getDeps)(request, {}),
  };
}
