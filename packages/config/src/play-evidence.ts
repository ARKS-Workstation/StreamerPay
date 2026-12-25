/**
 * When playing a creator copy shows what a streamer's channel is about (plan 10.2, 10.3, PROPOSED P18;
 * Privacy Policy 14.3, 14.6 and 14.9, which name both numbers).
 */
export const PLAY_EVIDENCE = {
  /** A stream shows our game once it was played for so long while the stream was on. */
  streamMinutes: 10,
  /** A video may be about a game that was played within so many days before it came out. */
  videoDays: 14,
} as const;
