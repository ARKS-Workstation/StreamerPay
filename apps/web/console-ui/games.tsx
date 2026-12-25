'use client';

import { Button, StatusChip, TextArea, TextField } from '@sp/ui/components';
import { CircleAlert, CircleCheck, TextSearch } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';

import styles from './console.module.css';
import games from './games.module.css';
import { consolePost, consoleRequest, LOST_QUESTION } from './console-request';
import { ReasonDialog } from './reason-dialog';

/** How one game's streams are found, as the page loads it. */
export interface GameRow {
  slug: string;
  title: string;
  igdbId: number | null;
  twitchCategoryId: string | null;
  streamNames: readonly string[];
  lastChapter: string | null;
}

/** A game that IGDB or Twitch has (the lookup route's FoundGame). */
interface FoundGame {
  name: string;
  igdbId: number | null;
  year: number | null;
  developers: string[];
  category: { id: string; name: string } | null;
}

/** What the settings come to (the check route's CheckedGame). */
interface CheckedGame {
  igdbId: number | null;
  twitchCategoryId: string | null;
  streamNames: string[];
  lastChapter: string | null;
  found: { igdb: { name: string; year: number | null } | null; category: string | null } | null;
}

const quoted = (text: string) => `“${text}”`;
const withYear = ({ name, year }: { name: string; year: number | null }) =>
  year === null ? name : `${name} (${year})`;

/** How a game's streams are found: by the best there is. */
function FoundBy({ game }: { game: GameRow }) {
  if (game.twitchCategoryId !== null) {
    return <StatusChip tone="success" label="Found by category" icon={CircleCheck} />;
  }
  return game.streamNames.length > 0 ? (
    <StatusChip tone="info" label="Found by title" icon={TextSearch} />
  ) : (
    <StatusChip tone="warning" label="Not found yet" icon={CircleAlert} />
  );
}

/**
 * The games (plan 10.1, 14.2), each with its IGDB entry, its Twitch category, the names to look for
 * in stream titles and its last chapter (11.4). Editing one opens a form in its card, with a lookup
 * on IGDB that fills in the IDs; what they stand for is restated before they are saved with a
 * reason.
 */
export function GameList({ rows }: { rows: readonly GameRow[] }) {
  return (
    <ul className={games.list}>
      {rows.map((game) => (
        <li key={game.slug}>
          <GameCard game={game} />
        </li>
      ))}
    </ul>
  );
}

function GameCard({ game }: { game: GameRow }) {
  const [editing, setEditing] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  const titleId = `game-${game.slug}`;
  const done = () => {
    setEditing(false);
    requestAnimationFrame(() => edit.current?.focus());
  };
  return (
    <section className={styles.entry} aria-labelledby={titleId} data-game={game.slug}>
      <div className={games.header}>
        <div className={games.heading}>
          <h2 className="t-h4" id={titleId}>
            {game.title}
          </h2>
          <FoundBy game={game} />
        </div>
        {editing ? null : (
          <Button
            ref={edit}
            size="sm"
            aria-label={`Edit ${game.title}`}
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )}
      </div>
      {editing ? (
        <GameForm game={game} onDone={done} />
      ) : (
        <dl className={`t-body ${styles.facts}`}>
          <dt>IGDB ID</dt>
          <dd>{game.igdbId ?? 'None yet'}</dd>
          <dt>Twitch category ID</dt>
          <dd>{game.twitchCategoryId ?? 'None yet'}</dd>
          <dt>Names in titles</dt>
          <dd>{game.streamNames.length > 0 ? game.streamNames.map(quoted).join(', ') : 'None'}</dd>
          <dt>Last chapter</dt>
          <dd>{game.lastChapter ?? 'None yet'}</dd>
        </dl>
      )}
    </section>
  );
}

type Field = 'igdbId' | 'twitchCategoryId' | 'streamNames' | 'lastChapter';

/** Which field a server error is about. */
const FIELD_OF: Readonly<Record<string, Field>> = {
  igdb_id: 'igdbId',
  igdb_taken: 'igdbId',
  igdb_unknown: 'igdbId',
  category_id: 'twitchCategoryId',
  category_taken: 'twitchCategoryId',
  category_unknown: 'twitchCategoryId',
  stream_names: 'streamNames',
  last_chapter: 'lastChapter',
};

/** What saving does, in the words a founder would check it by. */
function restatement(title: string, checked: CheckedGame): string {
  const { igdbId, twitchCategoryId, streamNames, lastChapter, found } = checked;
  const category = found?.category ? quoted(found.category) : twitchCategoryId;
  const ways = [
    ...(category === null ? [] : [`is in the Twitch category ${category}`]),
    ...(streamNames.length === 0
      ? []
      : [`has ${streamNames.map(quoted).join(' or ')} in its title`]),
  ];
  const says = [
    ways.length > 0
      ? `From now on, a stream counts as ${title} when it ${ways.join(' or ')}.`
      : `From now on, neither a category nor a title makes a stream count as ${title}.`,
  ];
  if (lastChapter !== null) {
    says.push(
      `A series of it is over once a streamer has reached ${quoted(lastChapter)} on stream.`,
    );
  }
  if (found?.igdb) says.push(`Its IGDB entry is ${quoted(withYear(found.igdb))}.`);
  if (!found && (igdbId !== null || twitchCategoryId !== null)) {
    says.push(
      'IGDB and Twitch couldn’t be asked what these IDs stand for, so check them yourself.',
    );
  }
  return says.join(' ');
}

function GameForm({ game, onDone }: { game: GameRow; onDone: () => void }) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [typed, setTyped] = useState<Record<Field, string>>({
    igdbId: String(game.igdbId ?? ''),
    twitchCategoryId: game.twitchCategoryId ?? '',
    streamNames: game.streamNames.join('\n'),
    lastChapter: game.lastChapter ?? '',
  });
  const [errors, setErrors] = useState<Partial<Record<Field | 'form', string>>>({});
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<CheckedGame | null>(null);
  const path = `/console/api/games/${encodeURIComponent(game.slug)}`;

  const focus = (field: Field) =>
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLElement>(`[name="${field}"]`)?.focus(),
    );
  const field = (name: Field) => ({
    name,
    value: typed[name],
    onChange: (event: { target: { value: string } }) =>
      setTyped({ ...typed, [name]: event.target.value }),
    ...(errors[name] ? { error: errors[name] } : {}),
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    const answer = await consoleRequest<CheckedGame>(`${path}/check`, typed, LOST_QUESTION);
    setBusy(false);
    if (answer.ok) return setChecked(answer.value);
    const about = FIELD_OF[answer.code];
    setErrors({ [about ?? 'form']: answer.message });
    if (about) focus(about);
  };

  return (
    <>
      <GameFinder
        game={game}
        onUse={({ igdbId, category }) => {
          setTyped({
            ...typed,
            igdbId: String(igdbId ?? ''),
            twitchCategoryId: category?.id ?? '',
          });
          setErrors({});
          focus('igdbId');
        }}
      />
      <form ref={form} className={styles.form} onSubmit={submit} noValidate>
        <div className={games.ids}>
          <TextField
            label="IGDB ID"
            help="Leave it empty until IGDB has the game."
            inputMode="numeric"
            autoComplete="off"
            {...field('igdbId')}
          />
          <TextField
            label="Twitch category ID"
            help="Leave it empty until Twitch has the category."
            inputMode="numeric"
            autoComplete="off"
            {...field('twitchCategoryId')}
          />
        </div>
        <TextArea
          label="Names in titles"
          help="One to a line. A stream with one in its title counts, so leave out names that other games use."
          rows={3}
          {...field('streamNames')}
        />
        <TextField
          label="Last chapter"
          help="The ID that the game sends for it, which its team knows. Reaching it on stream ends a series."
          autoComplete="off"
          spellCheck={false}
          {...field('lastChapter')}
        />
        {errors.form ? (
          <p role="alert" className={`t-body-sm ${styles.error}`}>
            {errors.form}
          </p>
        ) : null}
        <div className={styles.buttonRow}>
          <Button type="submit" variant="primary" size="sm" loading={busy}>
            Save
          </Button>
          <Button size="sm" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
      {checked ? (
        <ReasonDialog
          open
          onOpenChange={(open) => {
            if (!open) setChecked(null);
          }}
          title={`Change how ${game.title} is found?`}
          restatement={restatement(game.title, checked)}
          confirmLabel="Save"
          onConfirm={async (reason) => {
            const problem = await consolePost(path, { ...typed, reason });
            if (problem) return problem;
            router.refresh();
            onDone();
            return undefined;
          }}
        />
      ) : null}
    </>
  );
}

/** Looks a game up by name, so that nobody has to hunt for its IDs. */
function GameFinder({ game, onUse }: { game: GameRow; onUse: (found: FoundGame) => void }) {
  const [name, setName] = useState(game.title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<readonly FoundGame[]>([]);
  const [status, setStatus] = useState('');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFound([]);
    setStatus('');
    if (!name.trim()) return setError('Type the name to look for.');
    setError(null);
    setBusy(true);
    const answer = await consoleRequest<{ games: FoundGame[] }>(
      '/console/api/games/lookup',
      { name },
      LOST_QUESTION,
    );
    setBusy(false);
    if (!answer.ok) return setError(answer.message);
    const { length } = answer.value.games;
    setFound(answer.value.games);
    setStatus(
      length === 0
        ? `Neither IGDB nor Twitch has a game called ${quoted(name.trim())}.`
        : `${length === 1 ? '1 game' : `${length} games`} found.`,
    );
  };

  return (
    <div className={games.finder}>
      <form role="search" aria-label="Look the game up" onSubmit={submit} noValidate>
        <TextField
          label="Look it up on IGDB and Twitch"
          help="By its final name. It fills in both IDs."
          value={name}
          maxLength={100}
          autoComplete="off"
          autoFocus
          onChange={(event) => setName(event.target.value)}
          suffix={
            <Button type="submit" size="sm" loading={busy}>
              Look up
            </Button>
          }
          {...(error ? { error } : {})}
        />
      </form>
      <p role="status" className={`t-body-sm ${styles.muted}`}>
        {status}
      </p>
      {found.length > 0 ? (
        <ul className={styles.switchList} aria-label="Games found">
          {found.map((one) => (
            <li key={`${one.igdbId}-${one.category?.id}`} className={styles.switchRow}>
              <span className={games.found}>
                <span className="t-body">{withYear(one)}</span>
                <span className={`t-body-sm ${styles.muted}`}>
                  {[
                    ...one.developers,
                    one.igdbId === null ? 'Not on IGDB' : `IGDB ID ${one.igdbId}`,
                    one.category ? `Twitch category ${one.category.id}` : 'No Twitch category yet',
                  ].join(' · ')}
                </span>
              </span>
              <Button
                size="sm"
                aria-label={`Use this: ${withYear(one)}`}
                onClick={() => {
                  setFound([]);
                  setStatus(`Filled in the IDs of ${quoted(one.name)}. Nothing is saved yet.`);
                  onUse(one);
                }}
              >
                Use this
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
