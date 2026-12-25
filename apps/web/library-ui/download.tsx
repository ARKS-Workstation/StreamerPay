'use client';

import type { LibraryBuild } from '@sp/db';
import { Button, SegmentedControl } from '@sp/ui/components';
import { formatSize } from '@sp/ui/format';
import { useEffect, useId, useState } from 'react';

import type { DownloadLink } from '../lib/downloads';
import styles from './library.module.css';

type Platform = LibraryBuild['platform'];

const SYSTEM: Record<Platform, string> = { windows: 'Windows', macos: 'macOS' };

/** Where the page asks for a link to a build (`lib/downloads.ts`). */
const DOWNLOADS_PATH = '/library/downloads';

const OFFLINE = 'That didn’t go through. Check your connection, then try again.';

/** Asks for a link. What we say when there is none is for the person to read. */
async function linkTo(wanted: {
  licence: string;
  platform: Platform;
  channel: LibraryBuild['channel'];
}): Promise<DownloadLink | { problem: string }> {
  try {
    const response = await fetch(DOWNLOADS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(wanted),
      credentials: 'same-origin',
    });
    const answer = (await response.json()) as DownloadLink | { error: { message: string } };
    return 'error' in answer ? { problem: answer.error.message } : answer;
  } catch {
    return { problem: OFFLINE };
  }
}

/**
 * Downloading a build (design 7.2 Library item, Buyer Terms 9): the system where there is a choice,
 * and the button, which gets a link of its own for each press. A link starts one download for 15
 * minutes, and the browser takes it from there; after that a press gets a fresh one.
 */
export function Download({
  licence,
  builds,
  first,
  endsWithdrawal = false,
  primary = true,
}: {
  /** `entitlements.id`. */
  licence: string;
  /** The newest build for each system, all of one channel; at least one. */
  builds: readonly [LibraryBuild, ...LibraryBuild[]];
  /** The system this browser runs on, where we have a build for it. */
  first: Platform;
  /** The right to withdraw ends as the download starts (Withdrawal Wording 5.7). */
  endsWithdrawal?: boolean;
  primary?: boolean;
}) {
  const name = useId();
  const [platform, setPlatform] = useState(first);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** The link of the last press: until when it works, and whether that has passed. */
  const [link, setLink] = useState<{ until: number; over: boolean } | null>(null);
  const build = builds.find((one) => one.platform === platform) ?? builds[0];

  useEffect(() => {
    if (!link || link.over) return;
    const timer = setTimeout(
      () => setLink({ ...link, over: true }),
      Math.max(0, link.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [link]);

  const download = async () => {
    setBusy(true);
    setProblem(null);
    const answer = await linkTo({ licence, platform: build.platform, channel: build.channel });
    setBusy(false);
    if ('problem' in answer) {
      setProblem(answer.problem);
      return;
    }
    setLink({ until: Date.parse(answer.expiresAt), over: false });
    window.location.assign(answer.url);
  };

  return (
    <div className={styles.download} data-download={link ? (link.over ? 'over' : 'started') : ''}>
      {builds.length > 1 ? (
        <SegmentedControl
          label="Your system"
          name={name}
          options={builds.map((one) => ({ value: one.platform, label: SYSTEM[one.platform] }))}
          value={build.platform}
          onChange={(chosen) => {
            setPlatform(chosen);
            setLink(null);
          }}
        />
      ) : null}
      <Button
        variant={primary ? 'primary' : 'secondary'}
        size="lg"
        className={styles.get}
        loading={busy}
        onClick={() => void download()}
      >
        {link?.over ? 'Get a fresh link' : `Download for ${SYSTEM[build.platform]}`}
      </Button>
      <p className={`t-body-sm ${styles.quiet}`}>
        Version {build.version} · {formatSize(build.sizeBytes)}
      </p>
      {endsWithdrawal && !link ? (
        <p className="t-body-sm" data-ends-withdrawal="">
          Your right to withdraw ends when the download starts.
        </p>
      ) : null}
      <p className={`t-body-sm ${problem ? styles.problem : ''}`} role="status">
        {busy
          ? 'Preparing your download…'
          : (problem ??
            (link
              ? link.over
                ? 'That link has expired. If your download broke off, get a fresh one.'
                : 'Your download is starting.'
              : ''))}
      </p>
    </div>
  );
}
