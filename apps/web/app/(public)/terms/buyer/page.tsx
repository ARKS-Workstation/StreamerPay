import { legalMetadata, LegalText } from '../../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('buyer');

export default function BuyerTermsPage() {
  return <LegalText name="buyer" />;
}
