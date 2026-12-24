import { legalMetadata, LegalText } from '../../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('withdrawal');

export default function WithdrawalWordingPage() {
  return <LegalText name="withdrawal" />;
}
