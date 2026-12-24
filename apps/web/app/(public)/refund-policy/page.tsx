import { legalMetadata, LegalText } from '../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('refund-policy');

export default function RefundPolicyPage() {
  return <LegalText name="refund-policy" />;
}
