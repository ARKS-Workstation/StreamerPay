/**
 * The brand marks we show: the sign-in buttons' Twitch and Google marks (design 5.5, 7.2), the
 * Windows and Apple marks that say where a game runs (design 7.2 Game card), and Twitch's and
 * YouTube's beside a stream or a video (Content row). Never redrawn, recoloured only as each
 * brand's rules allow. Source in README.md.
 */

const TWITCH_GLITCH =
  'M17.458 0L0 46.556v186.201h63.983v34.934h34.931l34.898-34.934h52.36L256 162.954V0zm23.259 23.263H232.73v128.029l-40.739 40.741H128L93.113 226.92v-34.886H40.717zm64.008 116.405H128V69.844h-23.275zm63.997 0h23.27V69.844h-23.27z';

/** Twitch's Glitch, drawn in white (currentColor) as Twitch shows it on its purple. */
export function TwitchGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={(size * 268) / 256}
      viewBox="0 0 256 268"
      aria-hidden="true"
      focusable="false"
    >
      <path fill="currentColor" d={TWITCH_GLITCH} />
    </svg>
  );
}

/** Google's standard four-colour "G", which its sign-in branding requires unchanged. */
export function GoogleGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={(size * 262) / 256}
      viewBox="0 0 256 262"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="#4285F4"
        d="M255.878 133.451c0-10.734-.871-18.567-2.756-26.69H130.55v48.448h71.947c-1.45 12.04-9.283 30.172-26.69 42.356l-.244 1.622l38.755 30.023l2.685.268c24.659-22.774 38.875-56.282 38.875-96.027"
      />
      <path
        fill="#34A853"
        d="M130.55 261.1c35.248 0 64.839-11.605 86.453-31.622l-41.196-31.913c-11.024 7.688-25.82 13.055-45.257 13.055c-34.523 0-63.824-22.773-74.269-54.25l-1.531.13l-40.298 31.187l-.527 1.465C35.393 231.798 79.49 261.1 130.55 261.1"
      />
      <path
        fill="#FBBC05"
        d="M56.281 156.37c-2.756-8.123-4.351-16.827-4.351-25.82c0-8.994 1.595-17.697 4.206-25.82l-.073-1.73L15.26 71.312l-1.335.635C5.077 89.644 0 109.517 0 130.55s5.077 40.905 13.925 58.602z"
      />
      <path
        fill="#EB4335"
        d="M130.55 50.479c24.514 0 41.05 10.589 50.479 19.438l36.844-35.974C195.245 12.91 165.798 0 130.55 0C79.49 0 35.393 29.301 13.925 71.947l42.211 32.783c10.59-31.477 39.891-54.251 74.414-54.251"
      />
    </svg>
  );
}

/** The platforms a game can run on, as `games.platforms` names them. */
export type GamePlatform = 'windows' | 'mac';

const PLATFORM_NAME: Record<GamePlatform, string> = { windows: 'Windows', mac: 'macOS' };

/**
 * A platform mark at 16px (design 7.2 Game card), in one colour (currentColor), as both brands
 * allow, so it sits quietly in `--sp-text-2`. Named for screen readers: "Windows", "macOS".
 */
export function PlatformMark({ platform, size = 16 }: { platform: GamePlatform; size?: number }) {
  const name = PLATFORM_NAME[platform];
  if (platform === 'windows') {
    return (
      <svg width={size} height={size} viewBox="0 0 256 256" role="img" aria-label={name}>
        <path
          fill="currentColor"
          d="M0 0h121.329v121.329H0zm134.671 0H256v121.329H134.671zM0 134.671h121.329V256H0zm134.671 0H256V256H134.671z"
        />
      </svg>
    );
  }
  return (
    <svg
      width={(size * 256) / 315}
      height={size}
      viewBox="0 0 256 315"
      role="img"
      aria-label={name}
    >
      <path
        fill="currentColor"
        d="M213.803 167.03c.442 47.58 41.74 63.413 42.197 63.615c-.35 1.116-6.599 22.563-21.757 44.716c-13.104 19.153-26.705 38.235-48.13 38.63c-21.05.388-27.82-12.483-51.888-12.483c-24.061 0-31.582 12.088-51.51 12.871c-20.68.783-36.428-20.71-49.64-39.793c-27-39.033-47.633-110.3-19.928-158.406c13.763-23.89 38.36-39.017 65.056-39.405c20.307-.387 39.475 13.662 51.889 13.662c12.406 0 35.699-16.895 60.186-14.414c10.25.427 39.026 4.14 57.503 31.186c-1.49.923-34.335 20.044-33.978 59.822M174.24 50.199c10.98-13.29 18.369-31.79 16.353-50.199c-15.826.636-34.962 10.546-46.314 23.828c-10.173 11.763-19.082 30.589-16.678 48.633c17.64 1.365 35.66-8.964 46.64-22.262"
      />
    </svg>
  );
}

/** The platforms a streamer's channel can be on. */
export type ChannelPlatform = 'twitch' | 'youtube';

/** YouTube's icon: the screen, and the triangle that is cut out of it. */
const YOUTUBE_ICON =
  'M250.346 28.075A32.18 32.18 0 0 0 227.69 5.418C207.824 0 127.87 0 127.87 0S47.912.164 28.046 5.582A32.18 32.18 0 0 0 5.39 28.24c-6.009 35.298-8.34 89.084.165 122.97a32.18 32.18 0 0 0 22.656 22.657c19.866 5.418 99.822 5.418 99.822 5.418s79.955 0 99.82-5.418a32.18 32.18 0 0 0 22.657-22.657c6.338-35.348 8.291-89.1-.164-123.134' +
  'M102.421 128.06l66.328-38.418l-66.328-38.418z';

/**
 * Where a stream or a video is (design 7.2 Content row), in one colour (currentColor) like the
 * marks above. Named for screen readers: "Twitch", "YouTube".
 */
export function ChannelMark({ platform, size = 16 }: { platform: ChannelPlatform; size?: number }) {
  return platform === 'twitch' ? (
    <svg
      width={size}
      height={(size * 268) / 256}
      viewBox="0 0 256 268"
      role="img"
      aria-label="Twitch"
    >
      <path fill="currentColor" d={TWITCH_GLITCH} />
    </svg>
  ) : (
    <svg
      width={size}
      height={(size * 180) / 256}
      viewBox="0 0 256 180"
      role="img"
      aria-label="YouTube"
    >
      <path fill="currentColor" fillRule="evenodd" d={YOUTUBE_ICON} />
    </svg>
  );
}
