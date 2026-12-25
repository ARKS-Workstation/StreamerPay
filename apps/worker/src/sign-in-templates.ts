import { SIGN_IN_CODE_SECONDS } from '@sp/config';
import { signInCodeHash } from '@sp/db';
import { signInCode } from '@sp/domain';
import { CODE_SUBJECT, CodeEmail, renderEmail } from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';

/**
 * The email with a sign-in code (plan 6.1 step 2, design 10.2). The code is made again from its row
 * on every try, so it is stored nowhere but in the email. One that waited for as long as a code
 * works is not sent: whoever asked for it has asked again or left.
 */
export const signInCodeTemplate: MessageTemplate = {
  kind: 'sign_in_code',
  staleAfterSeconds: SIGN_IN_CODE_SECONDS,
  render: async (message, { sql, company, origin, sealing }) => {
    const id = message.signInCodeId;
    const codeHash = id ? await signInCodeHash(sql, id) : null;
    if (!id || !codeHash) throw new RenderRefused('it carries no sign-in code');
    const code = signInCode(sealing, { id, codeHash });
    if (!code) throw new RenderRefused('the key its code was made with is gone');
    const email = createElement(CodeEmail, {
      company,
      origin,
      context: "Here's your code for signing in to StreamerPay.",
      code,
    });
    return { subject: CODE_SUBJECT, ...(await renderEmail(email)) };
  },
};
