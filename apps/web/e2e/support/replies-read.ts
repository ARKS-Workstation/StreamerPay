import type { ReplyPreviewAnswer } from '../../lib/reply-import';

const lead = (n: number) => `01900000-0000-7000-8000-00000000000${n}`;

/**
 * What the upload of old replies answers once Claude has read them, for the checks of its page: no
 * check asks the Claude API, so this answer stands in for the route's.
 */
export const REPLIES_READ: ReplyPreviewAnswer = {
  unit: 'message',
  tiles: [
    { key: 'link', label: 'New links', count: 3 },
    { key: 'stop', label: 'Asked to stop', count: 0 },
    { key: 'no_link', label: 'No link found', count: 1 },
    { key: 'known', label: 'Nothing new', count: 2 },
    { key: 'not_a_lead', label: 'Not a lead', count: 14 },
    { key: 'skipped', label: 'Automatic', count: 5 },
  ],
  links: [
    {
      at: 2,
      leadId: lead(1),
      email: 'maya.plays@example.test',
      url: 'https://www.twitch.tv/maya_plays',
      byClaude: false,
      unsure: false,
    },
    {
      at: 4,
      leadId: lead(2),
      email: 'cy@example.test',
      url: 'https://www.twitch.tv/cy_after_dark',
      byClaude: true,
      unsure: false,
    },
    {
      at: 14,
      leadId: lead(3),
      email: 'jo@example.test',
      url: 'https://www.twitch.tv/jo_jo',
      byClaude: true,
      unsure: true,
    },
  ],
  linksTotal: 3,
  stops: [],
  stopsTotal: 0,
  rest: [
    { at: 6, email: 'dee@example.test', reason: 'We have a link for them already' },
    { at: 11, email: 'hal@example.test', reason: 'Names no channel' },
  ],
  restTotal: 2,
  unread: null,
};
