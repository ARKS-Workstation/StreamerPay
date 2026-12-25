/** "Mar 4, 2027, 09:00 UTC": an email cannot know its reader's time zone, so it names one. */
export const utc = (date: Date): string =>
  `${new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(date)} UTC`;
