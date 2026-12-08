/**
 * @sp/emails: React Email templates with typed ledger slots (plan 11.5, design 10).
 */
export { BaseLayout, type BaseLayoutProps } from './base-layout';
export { Details, InlineLink, MonoBlock, Paragraph, PrimaryButton, Title } from './parts';
export { renderEmail, type RenderedEmail } from './render';
export {
  EMAIL_SAMPLES,
  emailSamples,
  SAMPLE_COMPANY,
  SAMPLE_ORIGIN,
  type EmailSample,
} from './samples';
export { EMAIL_FONT_FILES, emailFontUrl } from './styles';
export { CODE_PREHEADER, CODE_SUBJECT, CodeEmail, type CodeEmailProps } from './templates/code';
export { ConfirmEmail, type ConfirmEmailProps } from './templates/confirm';
export { NoteEmail, type NoteEmailProps } from './templates/note';
