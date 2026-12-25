import type { LiveRow } from '../lib/release-view';

/**
 * What `release-cli` can change about the release that players have (plan 8.4). Whether it is
 * required, how long its manifest is good for and which build it points at are all signed with the
 * offline release key, so the console cannot change them: it gives the command to a founder, and
 * publishes the release that comes of it.
 */
export type LiveChange =
  | { kind: 'require' }
  | { kind: 'renew' }
  /** Back to a version they had before; `required` has everyone change before they play on. */
  | { kind: 'back'; to: string; required: boolean };

/** The command, to run where the release key may be opened. `key` is the current key's ID. */
export function releaseCommand(
  { slug, platform, channel, version }: Pick<LiveRow, 'slug' | 'platform' | 'channel' | 'version'>,
  change: LiveChange,
  key: string | null,
): string {
  const required = change.kind === 'require' || (change.kind === 'back' && change.required);
  return [
    `pnpm release-cli ${change.kind === 'back' ? 'rollback' : 'renew'}`,
    `--game ${slug} --platform ${platform} --channel ${channel}`,
    // Named, so that nothing else is signed if players have something else by then.
    change.kind === 'back' ? `--to ${change.to}` : `--version ${version}`,
    ...(required ? ['--required'] : []),
    // The name that `release-cli keys generate` gave the file.
    `--key ${key ?? 'release'}.private.pem`,
  ].join(' ');
}
