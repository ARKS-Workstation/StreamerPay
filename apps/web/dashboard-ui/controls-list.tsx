import { ControlRows, type ControlGroup } from '../chrome/controls';
import { DASHBOARD_NAV } from '../chrome/nav';
import { gameKey } from './places';

/** Every dashboard shortcut, grouped as a game's controls screen groups them (design 8.2). */
export function dashboardControls(games: readonly string[]): readonly ControlGroup[] {
  return [
    {
      title: 'Copy',
      controls: [
        { keys: ['c'], does: 'Your code' },
        ...games.flatMap((title, at) => {
          const key = gameKey(at);
          return key ? [{ keys: [key], does: `${title} link` }] : [];
        }),
      ],
    },
    {
      title: 'Go to',
      controls: DASHBOARD_NAV.flatMap(({ goKey, label }) =>
        goKey ? [{ keys: ['g', goKey], does: label }] : [],
      ),
    },
    {
      title: 'Do',
      controls: [
        { keys: ['t'], does: 'Make a tagged link' },
        {
          keys: ['s'],
          does: 'Streamer-safe on or off. While you’re live, hold it to turn it off.',
        },
        { keys: ['?'], does: 'Show these controls' },
        { keys: ['Esc'], does: 'Close a dialog or a menu' },
      ],
    },
  ];
}

/** The list `?` opens on the dashboard. */
export function ControlsList({ games }: { games: readonly string[] }) {
  return <ControlRows groups={dashboardControls(games)} />;
}
