import type { Scene } from '../scene';
import { activation } from './activation';
import { crashes } from './crashes';
import { creatorCopies } from './creator-copies';
import { licences } from './licences';
import { playtime } from './playtime';
import { updates } from './updates';

export interface Scenario {
  id: string;
  title: string;
  run: (scene: Scene) => Promise<void>;
}

/** What every SDK has to pass (plan 8.6). */
export const SCENARIOS: readonly Scenario[] = [
  ...activation,
  ...licences,
  ...updates,
  ...playtime,
  ...crashes,
  ...creatorCopies,
];
