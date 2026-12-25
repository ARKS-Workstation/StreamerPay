import type postgres from 'postgres';

/**
 * The streamers whose codes and pages the store's checks use, by handle, their primary code first
 * (6.2). A Twitch channel has a login; `picture` is a file of the picture hosts' stand-in
 * (`mock-assets.ts`); `invites` says who can invite other streamers (12.2).
 */
export const STORE_CREATORS = {
  maya: {
    codes: ['MAYA', 'MAYA_OLD'],
    status: 'active',
    channel: { platform: 'twitch', id: '5150', name: 'Maya', login: 'maya' },
    picture: 'creators/maya.png',
    invites: false,
  },
  alex: {
    codes: ['ALEX'],
    status: 'active',
    channel: { platform: 'youtube', id: 'UCalexalexalexalexalexal', name: 'Alex', login: null },
    picture: null,
    invites: true,
  },
  sam: {
    codes: ['SAM'],
    status: 'suspended',
    channel: { platform: 'twitch', id: '5151', name: 'Sam', login: 'sam' },
    picture: null,
    invites: false,
  },
} as const;

export type StoreCreator = keyof typeof STORE_CREATORS;

/**
 * Makes `STORE_CREATORS` with their channels and codes, each having agreed to the Creator Terms,
 * and says who they are. Their channels have a picture where something serves them: `pictures`.
 */
export async function seedStoreCreators(
  sql: postgres.Sql,
  { terms = '1.0', pictures }: { terms?: string; pictures?: string } = {},
): Promise<Record<StoreCreator, { userId: string; creatorId: string }>> {
  const made: Partial<Record<StoreCreator, { userId: string; creatorId: string }>> = {};
  for (const handle of Object.keys(STORE_CREATORS) as StoreCreator[]) {
    const { codes, status, channel, picture, invites } = STORE_CREATORS[handle];
    const email = `${handle}@example.test`;
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle, status, invite_unlocked_at)
      VALUES (${userId}, ${handle}, ${status}, ${invites ? new Date() : null})
      RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    for (const [index, code] of codes.entries()) {
      await sql`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES (${code}, ${creatorId}, ${index === 0})
      `;
    }
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                            avatar_url, verified_via)
      VALUES (${creatorId}, ${channel.platform}, ${channel.id}, ${channel.name}, ${channel.login},
              ${pictures && picture ? `${pictures}/${picture}` : null}, 'oauth')
    `;
    await sql`
      INSERT INTO terms_acceptances (user_id, document, version)
      VALUES (${userId}, 'creator', ${terms})
    `;
    made[handle] = { userId, creatorId };
  }
  return made as Record<StoreCreator, { userId: string; creatorId: string }>;
}
