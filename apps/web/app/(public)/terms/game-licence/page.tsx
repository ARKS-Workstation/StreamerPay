import { legalMetadata, LegalText } from '../../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('eula');

export default function GameLicencePage() {
  return <LegalText name="eula" />;
}
