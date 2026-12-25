import { NOTICE_DAYS } from '@sp/config';
import {
  DecisionRefused,
  endLicence,
  giveLicenceBack,
  giveUpLicence,
  keepLicence,
  LicenceError,
  mayGiveBack,
  pauseLicence,
  planLicenceEnd,
  type LicenceChange,
  type PersonLicence,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  LICENCE_BREACHES,
  licenceEndsOn,
  licenceMayEnd,
  letterLine,
  letterText,
  mayPauseLicence,
  REQUEST_ID_HEADER,
  withReference,
  type Keyring,
} from '@sp/domain';
import {
  checkDraft,
  endedNotice,
  gaveUpNotice,
  givenBackNotice,
  keptNotice,
  pausedNotice,
  plannedEndNotice,
  type LicenceNotice,
} from '@sp/emails';
import type postgres from 'postgres';
import { z } from 'zod';

import { BREACHES, LICENCE_PROBLEMS, MAIL_STOPPED } from '../chrome/licence-copy';
import { WORDS_MAX, WORDS_SLOT, type NoticeView } from '../chrome/notice-words';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webOurHosts } from './env';
import { errorResponse } from './http';
import { webMessageQueue } from './message-queue';
import { webSealing } from './sealing';
import { SIGNATURE } from './variants';

/**
 * What a founder does about the licence of somebody's copy, on that person's page (plan 14.2; Game
 * Licence 14, Buyer Terms 18.4 to 18.8): the buttons that a copy has now, with what its owner will
 * read, and the routes behind them. `@sp/db` decides whether it may happen; the page only leaves out what
 * that would refuse.
 */

export interface LicenceOption {
  value: string;
  label: string;
  /** What it means, shown once it is picked. */
  says?: string;
  /** What they read if it is this one. */
  notice: NoticeView;
  /** What they read if the copy is paused at once; null where that may not be. */
  paused?: NoticeView | null;
}

/** A button on a copy, and the dialog behind it. */
export interface LicenceAction {
  /** The last part of the change's address. */
  change: LicenceChangeName;
  /** The button. */
  label: string;
  title: string;
  says: string;
  submit: string;
  /** What to say once it is done. */
  done: string;
  destructive?: boolean;
  /** What is sent besides what the founder fills in. */
  body: Record<string, unknown>;
  choice?: { field: 'breach' | 'why'; label: string; options: readonly LicenceOption[] };
  words?: { label: string; help: string; optional: boolean };
  /** What they read, where that depends on no choice. */
  notice?: NoticeView;
}

/** Stands for the conversation's number while there is none: it is made as the email goes out. */
const NO_NUMBER = '······';

/** Everything that can be done about a copy now. */
export function licenceActions(
  licence: PersonLicence,
  { origin, now }: { origin: string; now: Date },
): LicenceAction[] {
  const { game, status, case: latest, thread, mailStopped } = licence;
  const open = latest && !latest.ended ? latest : null;
  // Nobody stops a decision by stopping our mail: what they would read stays in the conversation.
  const because = mailStopped ? MAIL_STOPPED[mailStopped] : null;
  const unsent = because
    ? ` Nothing can be sent to them now, because ${because}. What we write stays in the conversation.`
    : '';
  /** What to say once it is done; `unheard` where that says too much for somebody who got no email. */
  const done = (then: string, unheard = then) => (because ? `${unheard} They got no email.` : then);
  const bought = licence.order !== null;
  const disputed = licence.order?.status === 'disputed';
  const read = thread?.messages ?? 0;
  const words = WORDS_SLOT;
  const seen = (notice: LicenceNotice, reference = NO_NUMBER): NoticeView => ({
    ...notice,
    subject: withReference(notice.subject, reference),
  });
  const here = (notice: LicenceNotice) => seen(notice, thread?.reference);
  const anythingToAdd = {
    label: 'Anything to add',
    help: 'They read it word for word. Leave it empty if there is nothing.',
    optional: true,
  };

  if (status === 'revoked') {
    if (!mayGiveBack(licence)) return [];
    const back = (why: 'wrong' | 'asked') => here(givenBackNotice({ game, why, disputed, words }));
    return [
      {
        change: 'give-back',
        label: 'Give it back',
        title: 'Give this licence back?',
        says: because
          ? `The game is in their library again.${unsent}`
          : 'The game is in their library again, and they get an email.',
        submit: 'Give it back',
        done: done('They have the licence again.'),
        body: { read },
        choice: {
          field: 'why',
          label: 'Why',
          options: [
            { value: 'wrong', label: 'We were wrong to end it', notice: back('wrong') },
            { value: 'asked', label: 'They gave it up and want it back', notice: back('asked') },
          ],
        },
        words: anythingToAdd,
      },
    ];
  }

  const giveUp: LicenceAction = {
    change: 'give-up',
    label: 'Give it up for them',
    title: 'Give this licence up for good?',
    says: because
      ? `Only if they asked us to in writing (Game Licence 14.6). The game leaves their library. It is not a refund.${unsent}`
      : 'Only if they asked us to in writing (Game Licence 14.6). The game leaves their library, and they get an email. It is not a refund.',
    submit: 'Give it up',
    done: done('The licence has ended, as they asked.'),
    destructive: true,
    body: {},
    notice: open ? here(gaveUpNotice({ game, bought })) : seen(gaveUpNotice({ game, bought })),
  };
  if (!open) {
    const plan = (breach: (typeof LICENCE_BREACHES)[number], paused: boolean) =>
      seen(
        plannedEndNotice({
          ...{ game, breach, facts: words, paused, bought, origin },
          endsOn: licenceEndsOn(now),
        }),
      );
    return [
      {
        change: 'plan-end',
        label: 'End the licence',
        title: because ? 'Pause this copy now?' : 'End this licence?',
        says: because
          ? `Nothing can be sent to them now, because ${because}. A licence ends only after an email that reached them (Game Licence 14.2). Until then you can pause the copy, if waiting would do serious harm.`
          : `Only for a serious breach. They get an email, and have ${NOTICE_DAYS.licence} days to put it right or to tell us that we’re wrong (Game Licence 14.2). It never ends by itself: after that, one of us decides.`,
        submit: because ? 'Pause the copy' : 'Send email',
        done: done(
          'They have our email. It comes into the queue when their days are over, and when they answer.',
          'The copy is paused.',
        ),
        destructive: true,
        body: {},
        choice: {
          field: 'breach',
          label: 'What they did',
          options: LICENCE_BREACHES.filter(
            (breach) => because === null || mayPauseLicence(breach),
          ).map((breach) => ({
            value: breach,
            ...BREACHES[breach],
            notice: plan(breach, false),
            paused: mayPauseLicence(breach) ? plan(breach, true) : null,
          })),
        },
        words: {
          label: 'What we think happened',
          help: 'They read it word for word. Say what you saw and when. Name nobody else, and link to no other site.',
          optional: false,
        },
      },
      giveUp,
    ];
  }

  const paused = open.pausedAt !== null;
  const answered = (thread?.theirs ?? 0) > 0;
  const theyWrote = answered || open.elsewhere.messages > 0;
  const kept = (why: 'fixed' | 'wrong') => here(keptNotice({ game, why, paused, disputed, words }));
  return [
    {
      change: 'keep',
      label: 'Keep the licence',
      title: 'Keep this licence?',
      says: `${because ? 'The case is over.' : 'The case is over, and they get an email.'}${paused ? ' The copy isn’t paused any more.' : ''}${unsent}`,
      submit: 'Keep the licence',
      done: done('They keep the licence, and they know it.', 'They keep the licence.'),
      body: { caseId: open.id, read },
      choice: {
        field: 'why',
        label: 'Why',
        options: [
          { value: 'fixed', label: 'They put it right', notice: kept('fixed') },
          { value: 'wrong', label: 'We were wrong', notice: kept('wrong') },
        ],
      },
      words: anythingToAdd,
    },
    ...(mayPauseLicence(open.breach) && !paused
      ? [
          {
            change: 'pause' as const,
            label: 'Pause the copy',
            title: 'Pause this copy now?',
            says: `Only if waiting would do serious harm (Game Licence 14.4). They can’t download, activate or renew it${because ? '' : ', and get an email'}. A device that’s already activated plays on until its offline time runs out.${unsent}`,
            submit: 'Pause the copy',
            done: done('The copy is paused, and they know why.', 'The copy is paused.'),
            destructive: true,
            body: { caseId: open.id },
            words: {
              label: 'What we think happened',
              help: 'They read it word for word. Name nobody else, and link to no other site.',
              optional: false,
            },
            notice: here(pausedNotice({ game, facts: words, toldAt: open.openedAt, origin })),
          },
        ]
      : []),
    ...(licenceMayEnd(open.endsOn) <= now &&
    (answered || !open.undelivered) &&
    !open.elsewhere.waitingSince
      ? [
          {
            change: 'end' as const,
            label: 'End it now',
            title: 'End this licence now?',
            says: `The game leaves their library, and stops on each of their devices once that is online or its offline time runs out.${because ? unsent : ' They get an email.'}`,
            submit: 'End the licence',
            done: done('The licence has ended, and they know why.', 'The licence has ended.'),
            destructive: true,
            body: { caseId: open.id, read },
            words: {
              label: 'Our reasons',
              help: theyWrote
                ? 'Answer what they wrote. They read it word for word.'
                : 'They read it word for word. Leave it empty if our first email said it all.',
              optional: !theyWrote,
            },
            notice: here(
              endedNotice({
                ...{ game, breach: open.breach, words, toldAt: open.openedAt, bought, origin },
              }),
            ),
          },
        ]
      : []),
    giveUp,
  ];
}

/** What a change works with: the request it came with, who makes it, and how it writes to them. */
interface Making {
  request: Request;
  sql: postgres.Sql;
  origin: string;
  ourHosts: readonly string[];
  by: Omit<LicenceChange, 'reason' | 'signature'>;
}

/** Makes a change once the body is right. Answers with a refusal, or nothing. */
type Change = (making: Making) => Promise<Response | undefined>;

const change =
  <T extends object>(
    schema: z.ZodType<T>,
    make: (making: Making, input: T) => Promise<void>,
  ): Change =>
  async (making) => {
    const { request, ourHosts } = making;
    const body = await parse(request, schema);
    if (!body.ok) return body.response;
    // An email with such a link would never go out (`supportTemplate`), so nothing is decided with one.
    const words = 'words' in body.value ? body.value.words : null;
    const foreign = checkDraft(typeof words === 'string' ? words : '', { ourHosts }).some(
      ({ kind }) => kind === 'link' || kind === 'hidden_character',
    );
    if (foreign) {
      const wrong = 'Our emails link to no other site. Say in words where it was.';
      return errorResponse(request, 422, 'bad_words', wrong);
    }
    await make(making, body.value);
    return undefined;
  };

/** What a founder writes to somebody: their own lines, and nothing unseen in them. */
const words = z
  .string()
  .max(2 * WORDS_MAX)
  .transform(letterText)
  .pipe(z.string().min(1).max(WORDS_MAX));
/** What every change comes with: whose first name stands under the email, and why, for the log. */
const signed = {
  signature: z.string().max(100).transform(letterLine).pipe(z.string().regex(SIGNATURE)),
  reason: plainText(500),
};
/** How many messages of the conversation the page showed. */
const read = z.int().min(0).max(100_000);
const caseId = z.uuid();

const CHANGES = {
  /** Tells them that their licence will end, and pauses the copy at once if asked to (14.2, 14.4). */
  'plan-end': change(
    z.strictObject({ ...signed, breach: z.enum(LICENCE_BREACHES), pause: z.boolean(), words }),
    ({ sql, by, origin }, { words: facts, ...input }) =>
      planLicenceEnd(sql, {
        ...{ ...by, ...input },
        letter: (told) =>
          plannedEndNotice({
            ...told,
            ...{ facts, origin, paused: input.pause, breach: input.breach },
          }),
      }),
  ),
  /** Pauses the copy of an open case (14.4). */
  pause: change(
    z.strictObject({ ...signed, caseId, words }),
    ({ sql, by, origin }, { words: facts, ...input }) =>
      pauseLicence(sql, {
        ...{ ...by, ...input },
        letter: (told) => pausedNotice({ ...told, facts, origin }),
      }),
  ),
  /** They put it right, or we were wrong (14.3). */
  keep: change(
    z.strictObject({
      ...{ ...signed, caseId, read },
      ...{ why: z.enum(['fixed', 'wrong']), words: words.nullable() },
    }),
    ({ sql, by }, { words: added, ...input }) =>
      keepLicence(sql, {
        ...{ ...by, ...input },
        letter: (told) => keptNotice({ ...told, why: input.why, words: added ?? '' }),
      }),
  ),
  /** Ends the licence once their days are over (14.2, 14.5). */
  end: change(
    z.strictObject({ ...signed, caseId, read, words: words.nullable() }),
    ({ sql, by, origin }, { words: reasons, ...input }) =>
      endLicence(sql, {
        ...{ ...by, ...input, reasons: reasons !== null },
        letter: (told) => endedNotice({ ...told, words: reasons ?? '', origin }),
      }),
  ),
  /** Ends it for good because they asked us to (14.6). */
  'give-up': change(z.strictObject(signed), ({ sql, by }, input) =>
    giveUpLicence(sql, { ...by, ...input, letter: gaveUpNotice }),
  ),
  /** Gives back a licence that we ended (Buyer Terms 18.7). */
  'give-back': change(
    z.strictObject({ ...signed, read, why: z.enum(['wrong', 'asked']), words: words.nullable() }),
    ({ sql, by }, { words: added, ...input }) =>
      giveLicenceBack(sql, {
        ...{ ...by, ...input },
        letter: (told) => givenBackNotice({ ...told, why: input.why, words: added ?? '' }),
      }),
  ),
} satisfies Record<string, Change>;

/** The last part of a change's address. */
export type LicenceChangeName = keyof typeof CHANGES;

export interface LicenceDeps extends ConsoleDeps {
  /** Takes the email that tells them. */
  queue: () => Promise<TransactionalQueue>;
  sealing: Keyring;
  ourHosts: readonly string[];
}

const webDeps = (): LicenceDeps => ({
  ...webConsoleDeps(),
  ...{ queue: webMessageQueue, sealing: webSealing(), ourHosts: webOurHosts() },
});

/** POST `/console/api/licences/<id>/<name>`: makes the change, or says why it cannot be made. */
export function licenceChangeRoute(getDeps: () => LicenceDeps = webDeps) {
  return (request: Request, licenceId: string, name: string): Promise<Response> =>
    withConsole<object>(async (_request, _context, { founder }) => {
      const { sql, origin, queue, sealing, ourHosts, clock = () => new Date() } = getDeps();
      if (!Object.hasOwn(CHANGES, name)) {
        return errorResponse(request, 404, 'not_found', 'There is no such change.');
      }
      const requestId = acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
      try {
        const refused = await CHANGES[name as LicenceChangeName]({
          ...{ request, sql, origin, ourHosts },
          by: {
            ...{ licenceId, founderId: founder.userId, sealing, requestId, now: clock() },
            queue: await queue(),
          },
        });
        return refused ?? Response.json({}, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        // Nothing can be sent to them, for the reason that this names.
        if (error instanceof DecisionRefused) {
          return errorResponse(request, 409, 'refused', error.message);
        }
        if (!(error instanceof LicenceError)) throw error;
        const { status, message } = LICENCE_PROBLEMS[error.code];
        return errorResponse(request, status, error.code, message);
      }
    }, getDeps)(request, {});
}
