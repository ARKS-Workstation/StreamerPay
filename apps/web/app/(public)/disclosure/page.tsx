import { headers } from 'next/headers';

import { legalMetadata, LegalText } from '../../../legal-ui/legal-text';
import { readersCode } from '../../../lib/creator';

export const generateMetadata = () => legalMetadata('disclosure');

/** How to tell people what you earn (plan 9.9, 12.8), with lines that hold the reader's code. */
export default async function DisclosurePage() {
  return <LegalText name="disclosure" reader={await readersCode(await headers())} />;
}
