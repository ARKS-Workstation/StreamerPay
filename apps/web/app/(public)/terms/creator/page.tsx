import { legalMetadata, LegalText } from '../../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('creator');

export default function CreatorTermsPage() {
  return <LegalText name="creator" />;
}
