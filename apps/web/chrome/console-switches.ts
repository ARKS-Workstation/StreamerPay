/**
 * What each kill switch does (plan 3.8), in the console's words: its name, what runs while it is
 * on, and exactly what stops when it is paused (the confirm restates it, design 7.2).
 */
export interface SwitchCopy {
  label: string;
  /** What runs while it is on: the row's one-line effect. */
  running: string;
  /** What pausing stops, and what keeps working. */
  pausing: string;
}

export function switchCopy(name: string): SwitchCopy {
  if (name.startsWith('checkout:')) {
    const game = name.slice('checkout:'.length);
    return {
      label: `Checkout: ${game}`,
      running: `Buyers can buy ${game}.`,
      pausing: `Nobody can buy ${game} until checkout resumes. Its page and notify-me sign-ups stay up.`,
    };
  }
  const known: Record<string, SwitchCopy> = {
    signups_open: {
      label: 'Sign-ups',
      running: 'New streamers can join with Twitch or Google.',
      pausing:
        'The join page shows no sign-in buttons, and nobody new can join. Creators who have an account can still sign in.',
    },
    lead_waves: {
      label: 'Lead waves',
      running: 'Emails to leads, about launches and about playtests go out.',
      pausing:
        'No lead wave, launch email or playtest email goes out until it resumes, also none that waits already. Replies and sign-ins still work.',
    },
    agent_nudges: {
      label: 'Agent nudges',
      running: 'Agents may send streamers their nudges.',
      pausing: 'No agent nudge goes to any streamer until it resumes.',
    },
    overlay_alerts: {
      label: 'Overlay alerts',
      running: 'Sale alerts show in streamers’ OBS overlays.',
      pausing:
        'No overlay shows a sale alert and no in-game badge flashes until it resumes. Sales still count.',
    },
    payout_drafting: {
      label: 'Payout drafting',
      running: 'The worker drafts the monthly payout batch.',
      pausing: 'No payout batch is drafted until it resumes. Balances keep adding up.',
    },
    assistant: {
      label: 'AI assistant',
      running: 'An AI assistant answers questions on the help pages.',
      pausing: 'The help pages offer the support form in its place until it resumes.',
    },
  };
  return (
    known[name] ?? { label: name, running: 'Runs while on.', pausing: 'Paused until it resumes.' }
  );
}
