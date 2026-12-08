/**
 * Records the passkey fixture the console tests verify (M0.24b): a registration and a sign-in made
 * by Chromium's virtual WebAuthn authenticator (a platform authenticator with user verification,
 * as a phone or laptop passkey is), against the dev origin http://localhost:3000.
 *
 * It holds one registration and three sign-ins: two with user verification (counters 2 and 3)
 * and one without (counter 4), which the console must refuse. Re-record with Playwright's
 * Chromium installed (port 3000 must be free), then run `pnpm format`:
 *   NODE_PATH=<dir holding playwright> pnpm --filter @sp/web exec tsx test-fixtures/record-passkeys.ts
 */
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
}
interface Page {
  addInitScript(script: string): Promise<void>;
  goto(url: string): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => Promise<R>, arg: A): Promise<R>;
  context(): { newCDPSession(page: Page): Promise<CdpSession> };
}
interface Playwright {
  chromium: {
    launch(): Promise<{ newPage(): Promise<Page>; close(): Promise<void> }>;
  };
}

const ORIGIN = 'http://localhost:3000';
const RP_ID = 'localhost';
const USER_ID = '01890a5d-ac96-774b-bcce-b302099a8057';
const userHandle = Buffer.from(USER_ID.replaceAll('-', ''), 'hex');

const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end('<!doctype html><title>passkey fixture</title>');
});
await new Promise<void>((resolve) => server.listen(3000, 'localhost', resolve));

const playwright = createRequire(import.meta.url)('playwright') as Playwright;
const browser = await playwright.chromium.launch();
try {
  const page = await browser.newPage();
  // tsx names functions with a helper that does not exist in the page.
  await page.addInitScript('globalThis.__name = (fn) => fn;');
  await page.goto(`${ORIGIN}/`);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = (await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })) as { authenticatorId: string };

  const registrationOptions = await generateRegistrationOptions({
    rpName: 'StreamerPay',
    rpID: RP_ID,
    userName: 'founder@example.test',
    userID: userHandle,
    challenge: randomBytes(32),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const registration = await page.evaluate(
    async (options: PublicKeyCredentialCreationOptionsJSON) => {
      const decode = (value: string) =>
        Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const encode = (buffer: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(buffer)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      const credential = (await navigator.credentials.create({
        publicKey: {
          ...options,
          challenge: decode(options.challenge),
          user: { ...options.user, id: decode(options.user.id) },
          excludeCredentials: [],
        } as PublicKeyCredentialCreationOptions,
      })) as PublicKeyCredential;
      const response = credential.response as AuthenticatorAttestationResponse;
      return {
        id: credential.id,
        rawId: encode(credential.rawId),
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment,
        clientExtensionResults: credential.getClientExtensionResults(),
        response: {
          clientDataJSON: encode(response.clientDataJSON),
          attestationObject: encode(response.attestationObject),
          transports: response.getTransports(),
        },
      };
    },
    registrationOptions,
  );

  const signIn = async (userVerification: 'required' | 'discouraged' = 'required') => {
    const authenticationOptions = await generateAuthenticationOptions({
      rpID: RP_ID,
      challenge: randomBytes(32),
      userVerification,
    });
    const authentication = await page.evaluate(
      async (options: PublicKeyCredentialRequestOptionsJSON) => {
        const decode = (value: string) =>
          Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
            c.charCodeAt(0),
          );
        const encode = (buffer: ArrayBuffer) =>
          btoa(String.fromCharCode(...new Uint8Array(buffer)))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
        const credential = (await navigator.credentials.get({
          publicKey: {
            ...options,
            challenge: decode(options.challenge),
            allowCredentials: [],
          } as PublicKeyCredentialRequestOptions,
        })) as PublicKeyCredential;
        const response = credential.response as AuthenticatorAssertionResponse;
        return {
          id: credential.id,
          rawId: encode(credential.rawId),
          type: credential.type,
          authenticatorAttachment: credential.authenticatorAttachment,
          clientExtensionResults: credential.getClientExtensionResults(),
          response: {
            clientDataJSON: encode(response.clientDataJSON),
            authenticatorData: encode(response.authenticatorData),
            signature: encode(response.signature),
            userHandle: response.userHandle ? encode(response.userHandle) : undefined,
          },
        };
      },
      authenticationOptions,
    );
    return { challenge: authenticationOptions.challenge, response: authentication };
  };
  const firstSignIn = await signIn();
  const secondSignIn = await signIn();
  // A sign-in without user verification (no PIN or biometric), which the console must refuse.
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  const unverifiedSignIn = await signIn('discouraged');

  const fixture = {
    recordedWith: 'Chromium virtual authenticator (ctap2, internal, resident key, user verified)',
    origin: ORIGIN,
    rpID: RP_ID,
    userId: USER_ID,
    registration: { challenge: registrationOptions.challenge, response: registration },
    authentication: firstSignIn,
    secondAuthentication: secondSignIn,
    unverifiedAuthentication: unverifiedSignIn,
  };
  const file = join(import.meta.dirname, 'passkey.json');
  await writeFile(file, `${JSON.stringify(fixture, null, 2)}\n`);
  console.info(`Wrote ${file}`);
} finally {
  await browser.close();
  server.close();
}
