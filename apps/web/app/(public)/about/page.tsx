import { legalMetadata, LegalText } from '../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('about');

export default function AboutPage() {
  return <LegalText name="about" />;
}
