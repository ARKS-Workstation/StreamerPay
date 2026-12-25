/** The pictures in a streamer's kit (plan 9.9; design 7.3 "Kit assets"), and their sizes. */
export const KIT_PICTURES = {
  /** Twitch shows a panel's picture 320 pixels wide, and up to 600 high. */
  panel: { width: 320, height: 400 },
  /** For the upper middle of a Short, which is 1080 pixels wide. */
  card: { width: 900, height: 240 },
} as const;
export type KitPicture = keyof typeof KIT_PICTURES;

export const isKitPicture = (value: string): value is KitPicture =>
  Object.hasOwn(KIT_PICTURES, value);

/** A picture of the kit: where it is, how large, and what it is called once it is saved. */
export interface KitPictureFile {
  path: string;
  file: string;
  width: number;
  height: number;
}

/**
 * A creator's own picture for a game. The code is in its path, so that a browser which has kept the
 * picture asks again when they get another code; who they are comes from their session.
 */
export const kitPictureFile = (
  picture: KitPicture,
  slug: string,
  code: string,
): KitPictureFile => ({
  path: `/dashboard/tools/kit/${slug}/${picture}?code=${encodeURIComponent(code)}`,
  file: `streamerpay-${slug}-${picture}-${code}.png`,
  ...KIT_PICTURES[picture],
});
