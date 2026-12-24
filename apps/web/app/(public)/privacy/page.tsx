import { legalMetadata, LegalText } from '../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('privacy');

export default function PrivacyPolicyPage() {
  return <LegalText name="privacy" />;
}
