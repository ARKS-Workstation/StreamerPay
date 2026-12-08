/**
 * The two platform marks the sign-in buttons show (design 5.5, 7.2): never redrawn, recoloured
 * only as each brand's rules allow. Source in README.md.
 */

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
      <path
        fill="currentColor"
        d="M17.458 0L0 46.556v186.201h63.983v34.934h34.931l34.898-34.934h52.36L256 162.954V0zm23.259 23.263H232.73v128.029l-40.739 40.741H128L93.113 226.92v-34.886H40.717zm64.008 116.405H128V69.844h-23.275zm63.997 0h23.27V69.844h-23.27z"
      />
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
