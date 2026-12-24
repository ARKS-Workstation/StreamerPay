import { legalMetadata, LegalText } from '../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('cookies');

export default function CookieNoticePage() {
  return <LegalText name="cookies" />;
}
