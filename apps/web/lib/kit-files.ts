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
 * A creator's own picture for a game. What it says about them is in its path as well, so that a browser
 * which has kept the picture asks again once that is another code, or they got the game for free and
 * the picture has to say so (Creator Terms 19.4). The route itself goes by their session alone.
 */
export const kitPictureFile = (
  picture: KitPicture,
  slug: string,
  code: string,
  freeCopy: boolean,
): KitPictureFile => ({
  path: `/dashboard/tools/kit/${slug}/${picture}?code=${encodeURIComponent(code)}${freeCopy ? '&free=1' : ''}`,
  file: `streamerpay-${slug}-${picture}-${code}.png`,
  ...KIT_PICTURES[picture],
});
