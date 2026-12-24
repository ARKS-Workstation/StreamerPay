'use client';

import { CopyButton, EmptyState } from '@sp/ui/components';
import { Banknote, Lock, MonitorPlay, Wrench } from 'lucide-react';

/** What a section says before there is anything in it (design 9.3). */
const EMPTY = {
  money: {
    icon: Banknote,
    title: 'No sales yet.',
    body: 'Your first one shows up here the moment it happens.',
  },
  content: {
    icon: MonitorPlay,
    title: 'No streams spotted yet.',
    body: 'Go live with one of our games and it shows up here.',
  },
  tools: {
    icon: Wrench,
    title: 'No tools yet.',
    body: 'Chat commands, the stream overlay and the in-game badge will be here.',
  },
  invite: {
    icon: Lock,
    title: 'Invites are locked.',
    body: 'Go live with your own link once to unlock invites.',
  },
} as const;

export function EmptySection({
  section,
  link,
}: {
  section: keyof typeof EMPTY;
  /** The creator's own link, where sharing it is the way on. */
  link?: string;
}) {
  const { icon, title, body } = EMPTY[section];
  return (
    <EmptyState
      icon={icon}
      title={title}
      titleAs="h2"
      action={link ? <CopyButton value={link}>Copy your link</CopyButton> : undefined}
    >
      {body}
    </EmptyState>
  );
}
