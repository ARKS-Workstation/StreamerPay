import { CHAT_BOTS, chatPath, type ChatBot, type ChatCommand } from '@sp/domain';
import { CopyField, Tabs } from '@sp/ui/components';

import styles from './dashboard.module.css';

/** What there is to do in each bot before a line works in it, and to know about it. */
const BOTS: readonly { bot: ChatBot; before: string }[] = [
  {
    bot: 'nightbot',
    before:
      'Before you paste: make Nightbot a moderator in your channel, and turn off its own !game under its default commands.',
  },
  {
    bot: 'streamelements',
    // Creator Terms 36.3: only Nightbot tells us which channel asks.
    before:
      'Before you paste: make StreamElements a moderator in your channel. Its commands don’t count toward unlocking your invites, because it doesn’t tell us which channel they come from.',
  },
];

const COMMANDS: readonly { command: ChatCommand; note: string }[] = [
  { command: 'code', note: 'What your code does, and where to use it.' },
  { command: 'game', note: 'The game on your stream, or the last one you played.' },
  {
    command: 'earn',
    note: 'How other streamers join. It has your invite link once your invites are unlocked.',
  },
];

/**
 * The lines that add our commands to a streamer's own chat bot (plan 9.8, design 7.2), a tab a bot.
 * Under each stands what the bot answers right now, as their chat reads it.
 */
export function ChatLines({
  code,
  origin,
  replies,
}: {
  code: string;
  /** PUBLIC_ORIGIN, where the bots ask. */
  origin: string;
  /** The answer to each command, the same as the bots get. */
  replies: Readonly<Record<ChatCommand, string>>;
}) {
  return (
    <Tabs
      label="Chat bot"
      items={BOTS.map(({ bot, before }) => {
        const { name, line } = CHAT_BOTS[bot];
        return {
          value: bot,
          label: name,
          content: (
            <div className={styles.section}>
              <p className="t-body">{before}</p>
              <ul className={styles.links}>
                {COMMANDS.map(({ command, note }) => (
                  <li key={command} className={styles.kitPart} data-chat-line={command}>
                    <span className={styles.heading}>
                      <span className="t-mono-sm">!{command}</span>
                      <span className={`t-body-sm ${styles.quiet}`}>{note}</span>
                    </span>
                    <div className={styles.chatLine}>
                      <CopyField
                        label={`${name} line for !${command}`}
                        value={line(command, `${origin}${chatPath(code, command)}`)}
                      />
                      <p className={`t-body-sm ${styles.quiet}`}>
                        Your bot answers: <q>{replies[command]}</q>
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ),
        };
      })}
    />
  );
}
