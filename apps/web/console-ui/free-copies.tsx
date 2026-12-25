'use client';

import type { NoE3 } from '@sp/db';
import {
  Button,
  DataTable,
  Dialog,
  SelectField,
  StatusChip,
  TextField,
  type Column,
} from '@sp/ui/components';
import { CircleCheck, CircleDashed, CircleSlash, Clock, FlaskConical, Store } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import styles from './console.module.css';
import copies from './free-copies.module.css';
import { consolePost, consoleRequest } from './console-request';
import { ReasonDialog } from './reason-dialog';

const WHY = 'Say why, for the audit log.';
const ofThem = (count: number, one: string) => (count === 1 ? `1 ${one}` : `${count} ${one}s`);

/** Posts a change; returns the server's error, or nothing when it is made. */
async function post(path: string, body: unknown) {
  const answer = await consoleRequest(path, body);
  return answer.ok ? undefined : answer;
}

/**
 * A change that needs more than a reason: its fields and the reason in one dialog. Each problem
 * shows on its own field, and focus moves to the first.
 */
function FormDialog<Field extends string>({
  title,
  description,
  submitLabel,
  fields,
  read,
  about,
  onClose,
  children,
}: {
  title: string;
  description: ReactNode;
  submitLabel: string;
  /** The fields above the reason, in their order. */
  fields: readonly Field[];
  /** What to post, and where to; or what is wrong with the fields. */
  read: (
    data: FormData,
  ) => { path: string; body: Record<string, unknown> } | { errors: Partial<Record<Field, string>> };
  /** Which field a server's error is about. */
  about: Readonly<Record<string, Field>>;
  onClose: () => void;
  children: (errors: Partial<Record<Field, { error: string }>>) => ReactNode;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<Partial<Record<Field | 'reason' | 'form', string>>>({});
  const [busy, setBusy] = useState(false);

  const show = (found: typeof errors) => {
    setErrors(found);
    const first = [...fields, 'reason' as const].find((field) => found[field]);
    if (!first) return;
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus(),
    );
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const change = read(data);
    // One line: the audit log takes no line breaks.
    const reason = String(data.get('reason') ?? '')
      .trim()
      .replace(/\s+/g, ' ');
    if ('errors' in change || !reason) {
      return show({
        ...('errors' in change ? change.errors : {}),
        ...(reason ? {} : { reason: WHY }),
      } as typeof errors);
    }
    setBusy(true);
    setErrors({});
    const problem = await post(change.path, { ...change.body, reason });
    setBusy(false);
    if (problem) {
      return show({ [about[problem.code] ?? 'form']: problem.message } as typeof errors);
    }
    onClose();
    router.refresh();
  };
  const withError = Object.fromEntries(
    fields.flatMap((field) => (errors[field] ? [[field, { error: errors[field] }]] : [])),
  ) as Partial<Record<Field, { error: string }>>;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={title}
      description={description}
    >
      <form ref={form} className={styles.form} onSubmit={submit} noValidate>
        {children(withError)}
        <TextField
          label="Reason"
          name="reason"
          help="Goes in the audit log, with your name."
          maxLength={500}
          autoComplete="off"
          {...(errors.reason ? { error: errors.reason } : {})}
        />
        {errors.form ? (
          <p role="alert" className={`t-body-sm ${styles.error}`}>
            {errors.form}
          </p>
        ) : null}
        <div className={copies.submit}>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Whether people hear of a playtest that runs (T36). */
export type PlaytestNews =
  /** Creators who know when it ends, and leads whose E3 was about it. */
  | { told: true; creators: number; leads: number }
  | {
      told: false;
      /** What has to be there first. */
      missing: 'build' | 'wording' | null;
      /** How many leads would get E3 about it now, or why none does. */
      leads: number | NoE3;
    };

/** A game with its free copies, as the page loads it. */
export interface GameCopiesRow {
  slug: string;
  title: string;
  status: 'announced' | 'playtest' | 'on_sale';
  /** When its playtest ends, or when the last one ended: for the reader, and as a time. */
  end: { label: string; at: string } | null;
  /** Null without a playtest. */
  news: PlaytestNews | null;
  creator: number;
  playtest: number;
  review: number;
}

const STATE = {
  announced: { tone: 'info', label: 'Announced', icon: Clock },
  playtest: { tone: 'success', label: 'Playtest open', icon: FlaskConical },
  on_sale: { tone: 'info', label: 'On sale', icon: Store },
} as const;

/**
 * Each game's playtest and how many free copies it has (plan 9.2, T36): a founder opens a playtest
 * until a date, has us tell people of it, moves that date, or ends it now, with a reason.
 */
export function PlaytestList({
  games,
  playtesters,
  maxDays,
  leadsAnHour,
}: {
  games: readonly GameCopiesRow[];
  /** How many creators get a playtest copy when one opens now. */
  playtesters: number;
  maxDays: number;
  /** How many leads get E3 in an hour. */
  leadsAnHour: number;
}) {
  return (
    <ul className={copies.list}>
      {games.map((game) => (
        <li key={game.slug}>
          <GameCard
            game={game}
            playtesters={playtesters}
            maxDays={maxDays}
            leadsAnHour={leadsAnHour}
          />
        </li>
      ))}
    </ul>
  );
}

const MISSING = {
  build: 'Publish a build to its playtest channel first, under Releases.',
  wording: 'Approve the wording of the invitation first, under Messages.',
} as const;

function GameCard({
  game,
  playtesters,
  maxDays,
  leadsAnHour,
}: {
  game: GameCopiesRow;
  playtesters: number;
  maxDays: number;
  leadsAnHour: number;
}) {
  const router = useRouter();
  const card = useRef<HTMLElement>(null);
  const [doing, setDoing] = useState<'open' | 'tell' | 'end' | null>(null);
  const [sent, setSent] = useState(false);
  const titleId = `copies-${game.slug}`;
  const running = game.status === 'playtest';
  const { news } = game;
  // The button that was pressed goes away with the refresh, so the keyboard moves to the next one.
  useEffect(() => {
    if (sent && news?.told && document.activeElement === document.body) {
      card.current?.querySelector('button')?.focus();
    }
  }, [sent, news]);
  return (
    <section ref={card} className={styles.entry} aria-labelledby={titleId} data-copies={game.slug}>
      <div className={copies.header}>
        <div className={copies.heading}>
          <h3 className="t-h4" id={titleId}>
            {game.title}
          </h3>
          <StatusChip {...STATE[game.status]} />
        </div>
        {game.status === 'on_sale' ? null : (
          <div className={styles.buttonRow}>
            {news && !news.told ? (
              <Button
                size="sm"
                aria-label={`Send the invitations: ${game.title}`}
                onClick={() => setDoing('tell')}
                {...(news.missing ? { disabledReason: MISSING[news.missing] } : {})}
              >
                Send the invitations
              </Button>
            ) : null}
            <Button
              size="sm"
              aria-label={`${running ? 'Move the end' : 'Open a playtest'}: ${game.title}`}
              onClick={() => setDoing('open')}
            >
              {running ? 'Move the end' : 'Open a playtest'}
            </Button>
            {running ? (
              <Button
                size="sm"
                aria-label={`End now: ${game.title}`}
                onClick={() => setDoing('end')}
              >
                End now
              </Button>
            ) : null}
          </div>
        )}
      </div>
      <dl className={`t-body ${styles.facts}`}>
        {game.end ? (
          <>
            <dt>{running ? 'Playtest ends' : 'Last playtest ended'}</dt>
            <dd data-when="">{game.end.label}</dd>
          </>
        ) : null}
        {news?.told ? (
          <>
            <dt>Creators told</dt>
            <dd data-count="">
              {news.creators} of {game.playtest}
            </dd>
            <dt>Leads told</dt>
            <dd data-count="">{news.leads}</dd>
          </>
        ) : null}
        <dt>Creator copies</dt>
        <dd data-count="">{game.creator}</dd>
        <dt>Playtest copies</dt>
        <dd data-count="">{game.playtest}</dd>
        <dt>Review copies</dt>
        <dd data-count="">{game.review}</dd>
      </dl>
      <span className="sp-visually-hidden" role="status">
        {sent ? `The invitations to the playtest of ${game.title} are going out.` : ''}
      </span>
      {doing === 'open' ? (
        <PlaytestDialog
          game={game}
          playtesters={playtesters}
          maxDays={maxDays}
          onClose={() => setDoing(null)}
        />
      ) : null}
      <ReasonDialog
        open={doing === 'tell'}
        onOpenChange={(open) => {
          if (!open) setDoing(null);
        }}
        title={`Tell people of the playtest of ${game.title}?`}
        restatement={whoIsTold(game, leadsAnHour)}
        confirmLabel="Send the invitations"
        onConfirm={async (reason) => {
          const problem = await consolePost(`${playtestPath(game)}/tell`, { reason });
          if (!problem) setSent(true);
          router.refresh();
          return problem;
        }}
      />
      <ReasonDialog
        open={doing === 'end'}
        onOpenChange={(open) => {
          if (!open) setDoing(null);
        }}
        title={`End the playtest of ${game.title}?`}
        restatement={[
          whoLoses(game),
          'Creators keep their own copy of the game.',
          ...(knowTheEnd(game) > 0 ? [`${whoKnows(game)} an email about it.`] : []),
        ].join(' ')}
        confirmLabel="End the playtest"
        destructive
        onConfirm={async (reason) => {
          const problem = await consolePost(`${playtestPath(game)}/end`, { reason });
          if (!problem) router.refresh();
          return problem;
        }}
      />
    </section>
  );
}

/** What ending a playtest now takes away. */
function whoLoses({ playtest, end }: GameCopiesRow): string {
  if (playtest === 0) return 'Nobody has a playtest copy of it.';
  const copies = playtest === 1 ? '1 playtest copy ends' : `${playtest} playtest copies end`;
  return `${copies} now instead of ${end?.label ?? 'later'}.`;
}

/** How many creators were told the day on which it ends now. */
const knowTheEnd = ({ news }: GameCopiesRow): number => (news?.told ? news.creators : 0);
const whoKnows = (game: GameCopiesRow): string =>
  knowTheEnd(game) === 1
    ? '1 creator who was told that day gets'
    : `${knowTheEnd(game)} creators who were told that day get`;

const NO_E3: Readonly<Record<NoE3, string>> = {
  no_wording: 'Leads hear nothing until you approve a wording of E3.',
  ends_soon:
    'Leads hear nothing of it, because it ends too soon: their one E3 waits for more news.',
  other_playtest: 'Leads get E3 about another playtest, which people were told of first.',
};

/** Who gets an email when a founder sends the invitations. */
function whoIsTold({ playtest, end, news }: GameCopiesRow, leadsAnHour: number): string {
  const day = end?.label ?? 'later';
  const creators =
    playtest === 0
      ? `Nobody has a playtest copy yet. Whoever gets one while it runs gets an invitation, which names its end: ${day}.`
      : `${ofThem(playtest, 'creator')} with a playtest copy ${playtest === 1 ? 'gets' : 'get'} an invitation, which names its end: ${day}. So does whoever gets a copy while it runs.`;
  const leads = news?.told === false ? news.leads : 0;
  if (typeof leads === 'string') return `${creators} ${NO_E3[leads]}`;
  return leads === 0
    ? `${creators} Leads get E3 about it once they have had E1 and E2.`
    : `${creators} ${ofThem(leads, 'lead')} who had E1 and E2 ${leads === 1 ? 'gets' : 'get'} E3 about it, ${leadsAnHour} an hour at most, and others as their turn comes.`;
}

const playtestPath = ({ slug }: GameCopiesRow) =>
  `/console/api/games/${encodeURIComponent(slug)}/playtest`;

/** A playtest runs for 2 to 4 weeks (T36): the form offers three. */
const OFFERED_DAYS = 21;

/** The value a `datetime-local` field takes for a moment, in the browser's own time zone. */
function localInput(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${day}T${two(at.getHours())}:${two(at.getMinutes())}`;
}

function PlaytestDialog({
  game,
  playtesters,
  maxDays,
  onClose,
}: {
  game: GameCopiesRow;
  playtesters: number;
  maxDays: number;
  onClose: () => void;
}) {
  const running = game.status === 'playtest';
  // Worked out as the dialog opens, so a page that was left open offers no day in the past.
  const [end] = useState(() => {
    if (running && game.end) return localInput(new Date(game.end.at));
    const day = new Date();
    day.setDate(day.getDate() + OFFERED_DAYS);
    day.setHours(18, 0, 0, 0);
    return localInput(day);
  });
  const who =
    playtesters === 0
      ? 'No creator has full tier and a verified channel yet. Whoever gets there while it runs gets a playtest copy.'
      : `${ofThem(playtesters, 'creator')} at full tier with a verified channel ${playtesters === 1 ? 'gets' : 'get'} a playtest copy now, and so does whoever gets there while it runs.`;
  return (
    <FormDialog
      title={running ? 'Move the end of the playtest?' : `Open a playtest of ${game.title}?`}
      description={
        running
          ? `The playtest of ${game.title} and every copy for it end ${game.end?.label ?? 'later'}. ${knowTheEnd(game) > 0 ? `${whoKnows(game)} an email with the new one.` : 'Nobody has been told that day yet.'}`
          : `${who} All of these copies end with the playtest.`
      }
      submitLabel={running ? 'Move the end' : 'Open the playtest'}
      fields={['endsAt']}
      about={{ in_past: 'endsAt', too_far: 'endsAt', unchanged: 'endsAt' }}
      read={(data) => {
        const endsAt = new Date(String(data.get('endsAt') ?? ''));
        return Number.isNaN(endsAt.getTime())
          ? { errors: { endsAt: 'Pick when it ends.' } }
          : { path: playtestPath(game), body: { endsAt: endsAt.toISOString() } };
      }}
      onClose={onClose}
    >
      {({ endsAt }) => (
        <TextField
          label="Ends"
          name="endsAt"
          type="datetime-local"
          help={`In your time zone, ${maxDays} days from now at most.`}
          defaultValue={end}
          {...endsAt}
        />
      )}
    </FormDialog>
  );
}

/** A review copy, as the page loads it. */
export interface ReviewCopyRow {
  id: string;
  /** Null when the account is gone, with its address. */
  email: string | null;
  game: string;
  given: string;
  /** Who gave it and why: "ada@…: Launch review". */
  note: string;
  state: 'unused' | 'used' | 'ended';
  /** "2 of 3 devices", or when it ended. */
  detail: string | null;
}

const COPY_STATE = {
  unused: { tone: 'info', label: 'Not used yet', icon: CircleDashed },
  used: { tone: 'success', label: 'In use', icon: CircleCheck },
  ended: { tone: 'info', label: 'Ended', icon: CircleSlash },
} as const;

/** The review copies (plan 6.2), the newest first. One that nobody has used can be taken back. */
export function ReviewCopyTable({ rows }: { rows: readonly ReviewCopyRow[] }) {
  const router = useRouter();
  const [taking, setTaking] = useState<ReviewCopyRow | null>(null);
  const columns: readonly Column<ReviewCopyRow>[] = [
    {
      key: 'email',
      header: 'Who',
      render: (row) =>
        row.email ? (
          <span className={copies.address}>{row.email}</span>
        ) : (
          <span className={styles.muted}>Account deleted</span>
        ),
    },
    { key: 'game', header: 'Game', render: (row) => row.game },
    {
      key: 'given',
      header: 'Given',
      render: (row) => (
        <span className={copies.stack}>
          <span data-when="">{row.given}</span>
          <span className={`t-body-sm ${styles.muted}`}>{row.note}</span>
        </span>
      ),
    },
    {
      key: 'state',
      header: 'State',
      render: (row) => (
        <span className={copies.stack}>
          <StatusChip {...COPY_STATE[row.state]} />
          {row.detail ? <span className={`t-body-sm ${styles.muted}`}>{row.detail}</span> : null}
        </span>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      render: (row) =>
        row.state === 'unused' ? (
          <Button
            size="sm"
            aria-label={`Take back ${row.game} from ${row.email ?? 'a deleted account'}`}
            onClick={() => setTaking(row)}
          >
            Take back
          </Button>
        ) : null,
    },
  ];
  return (
    <>
      <DataTable
        label="Review copies"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        empty={{
          title: 'No review copies yet.',
          body: 'Give one to a reviewer, a journalist or anyone else who should play for free.',
        }}
      />
      <ReasonDialog
        open={taking !== null}
        onOpenChange={(open) => {
          if (!open) setTaking(null);
        }}
        title="Take back this review copy?"
        restatement={
          taking ? `${taking.email ?? 'They'} can no longer activate ${taking.game} with it.` : ''
        }
        confirmLabel="Take back"
        destructive
        onConfirm={async (reason) => {
          if (!taking) return undefined;
          const problem = await consolePost(`/console/api/review-copies/${taking.id}/take-back`, {
            reason,
          });
          if (!problem) router.refresh();
          return problem;
        }}
      />
    </>
  );
}

/** Gives a review copy (plan 6.2): to whom, of which game, and why. */
export function GiveReviewCopy({
  games,
  devices,
}: {
  games: readonly { slug: string; title: string }[];
  /** How many devices one copy may be active on (P11). */
  devices: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        Give a review copy
      </Button>
      {open ? (
        <FormDialog
          title="Give a review copy"
          description={`They play the game for free, on ${devices} devices. No email goes out, so tell them yourself: they sign in with this address to activate it.`}
          submitLabel="Give the copy"
          fields={['email', 'game']}
          about={{ email: 'email', has_one: 'email', unknown_game: 'game' }}
          read={(data) => {
            const email = String(data.get('email') ?? '').trim();
            return email
              ? {
                  path: '/console/api/review-copies',
                  body: { email, game: String(data.get('game') ?? '') },
                }
              : { errors: { email: 'Type their email address.' } };
          }}
          onClose={() => setOpen(false)}
        >
          {({ email, game }) => (
            <>
              <TextField
                label="Email"
                name="email"
                type="email"
                autoComplete="off"
                maxLength={320}
                autoFocus
                {...email}
              />
              <SelectField
                label="Game"
                name="game"
                options={games.map(({ slug, title }) => ({ value: slug, label: title }))}
                {...game}
              />
            </>
          )}
        </FormDialog>
      ) : null}
    </>
  );
}
