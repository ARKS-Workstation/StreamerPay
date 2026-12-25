import { claudeEnvironmentSchema, loadEnvironment, terms } from '@sp/config';
import { claudeClient, type Claude } from '@sp/integrations';

import { webLogger } from './log';

let claude: Claude | null | undefined;

/** The web app's Claude client, made on first use; null without a key. */
export function webClaude(): Claude | null {
  if (claude === undefined) {
    const { ANTHROPIC_API_KEY: apiKey, ANTHROPIC_API_ORIGIN: origin } =
      loadEnvironment(claudeEnvironmentSchema);
    claude = apiKey
      ? claudeClient({
          ...{ apiKey, origin, model: terms.ai_model },
          log: (usage) => webLogger().info(usage, 'claude answered'),
        })
      : null;
  }
  return claude;
}
