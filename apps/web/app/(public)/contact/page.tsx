import { legalMetadata, LegalText } from '../../../legal-ui/legal-text';

export const generateMetadata = () => legalMetadata('contact');

export default function ContactPage() {
  return <LegalText name="contact" />;
}
