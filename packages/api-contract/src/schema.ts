import { Type, type Static, type TSchema } from 'typebox';

/**
 * A closed set of strings, written with its `type` so code generators for C# and C++ make a string
 * enum of it.
 */
export const strings = <const Values extends string[]>(
  values: readonly [...Values],
  options: { title?: string; description?: string } = {},
) => Type.Enum(values, { type: 'string', ...options });

/**
 * A named schema with words of its own for this one use. The OpenAPI file keeps the reference to
 * the shared schema and puts the description beside it.
 */
export function described<Schema extends TSchema>(schema: Schema, description: string): Schema {
  const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(schema)) as Schema;
  return Object.defineProperty(copy, 'description', {
    value: description,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Either the value, or null when there is none. */
export const nullable = <Schema extends TSchema>(schema: Schema) =>
  Type.Union([schema, Type.Null()]);

const HEX = '[0-9a-fA-F]';

/** A UUID in its usual form. Capitals are accepted; the server compares and stores lowercase. */
export const Uuid = Type.String({
  title: 'Uuid',
  description: 'A UUID in its usual 36-character form.',
  format: 'uuid',
  pattern: `^${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}$`,
});

export const Timestamp = Type.String({
  title: 'Timestamp',
  description: 'A moment in UTC, as RFC 3339 writes it, ending in `Z`: `2027-03-01T18:30:00Z`.',
  format: 'date-time',
  pattern:
    '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]{1,9})?Z$',
});

export const Sha256 = Type.String({
  title: 'Sha256',
  description: 'A SHA-256 hash as 64 lowercase hex characters.',
  pattern: '^[0-9a-f]{64}$',
});

/** The same rule as the `games.slug` column. */
export const GameId = Type.String({
  title: 'GameId',
  description: "The game's permanent ID, the same as in its page address, such as `horror`.",
  pattern: '^[a-z][a-z0-9-]{1,39}$',
});

export const InstallId = Type.String({
  title: 'InstallId',
  description:
    'A random UUID (version 4) the game makes once for each install and keeps. It is never made ' +
    'from a hardware serial or anything else about the device. Only after `refresh_token_reused` ' +
    'does an install get another one, since a copy of it on another computer has the same.',
  format: 'uuid',
  pattern: `^${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}$`,
});

export const Platform = strings(['windows', 'macos'], {
  title: 'Platform',
  description: 'The operating system the game runs on.',
});
export type Platform = Static<typeof Platform>;

export const Channel = strings(['stable', 'playtest', 'early'], {
  title: 'Channel',
  description:
    'Which releases a build follows: `stable` for everyone with a licence, `playtest` for ' +
    'playtest licences, `early` for proven sellers who asked for early builds.',
});
export type Channel = Static<typeof Channel>;

/** The same rule as the `releases.version` column. */
export const Version = Type.String({
  title: 'Version',
  description: 'A version of the game, `major.minor.patch` with an optional suffix: `1.3.0`.',
  pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+([-+][0-9A-Za-z.-]+)?$',
  maxLength: 64,
});

export const LicenceKind = strings(['purchase', 'creator', 'playtest', 'review'], {
  title: 'LicenceKind',
  description: 'How the player got the game. The badge exists only under a `creator` licence.',
});
export type LicenceKind = Static<typeof LicenceKind>;

export const KeyId = Type.String({
  title: 'KeyId',
  description:
    'Names the key that made a signature. The SDK ships with the current and the next public key ' +
    'of each kind, and refuses a signature by any other.',
  pattern: '^[A-Za-z0-9_.-]{1,64}$',
});

/** A secret the server hands out. The game stores it and sends it back as it is. */
export const opaque = (title: string, description: string) =>
  Type.String({
    title,
    description: `${description} Opaque: store it and send it back unchanged.`,
    pattern: '^[A-Za-z0-9._~-]+$',
    minLength: 16,
    maxLength: 512,
  });

/** Printable ASCII, at most 255 characters, as the `api_idempotency.key` column takes it. */
export const IDEMPOTENCY_KEY_PATTERN = '^[\\x21-\\x7e]{1,255}$';
