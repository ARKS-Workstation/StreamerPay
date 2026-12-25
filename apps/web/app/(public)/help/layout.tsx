import { ASSISTANT } from '@sp/config';
import type { ReactNode } from 'react';

import { AssistantProvider } from '../../../help-ui/assistant';
import { assistantOpen } from '../../../lib/assistant';

/** The help pages with the AI assistant over them (plan 14.1), while there is one. */
export default async function HelpLayout({ children }: { children: ReactNode }) {
  return (
    <AssistantProvider answers={await assistantOpen()} questionMax={ASSISTANT.questionMax}>
      {children}
    </AssistantProvider>
  );
}
