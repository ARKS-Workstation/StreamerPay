import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

import { insertPasskey } from '@sp/db';
import type postgres from 'postgres';

import { userHandle } from '../lib/passkey-check';

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const base64url = (data: Uint8Array) => Buffer.from(data).toString('base64url');

/** What a browser gets of the options that the server made. */
export interface AskedPasskey {
  challenge: string;
  rpId?: string;
  allowCredentials?: { id: string }[];
}

/**
 * A passkey in software, for tests of what a founder confirms: it signs challenges that the server
 * made a moment ago, which the recorded answers of `passkey.json` cannot.
 */
export class SoftPasskey {
  readonly id = base64url(randomBytes(32));
  /** Counts each use, as a security key does. */
  counter = 1;
  private readonly key: KeyObject;
  private readonly cose: Uint8Array;

  constructor(
    readonly userId: string,
    readonly origin: string,
  ) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { x = '', y = '' } = publicKey.export({ format: 'jwk' });
    this.key = privateKey;
    // A COSE key: { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }.
    this.cose = Buffer.concat([
      Buffer.from('a5010203262001215820', 'hex'),
      Buffer.from(x, 'base64url'),
      Buffer.from('225820', 'hex'),
      Buffer.from(y, 'base64url'),
    ]);
  }

  /** Makes it one of its founder's passkeys. */
  async register(sql: postgres.Sql, at: Date): Promise<this> {
    await insertPasskey(
      sql,
      {
        ...{ id: this.id, userId: this.userId, publicKey: this.cose, signCount: this.counter },
        ...{ transports: ['internal'], deviceType: 'singleDevice', backedUp: false, name: 'Soft' },
      },
      at,
    );
    return this;
  }

  /** Answers a challenge, as the browser does once its owner has touched the device. */
  answer(asked: AskedPasskey, { ownerChecked = true, origin = this.origin } = {}) {
    this.counter += 1;
    const clientData = JSON.stringify({
      ...{ type: 'webauthn.get', challenge: asked.challenge, origin, crossOrigin: false },
    });
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const authenticatorData = Buffer.concat([
      sha256(asked.rpId ?? new URL(this.origin).hostname),
      Buffer.from([ownerChecked ? 0x05 : 0x01]),
      counter,
    ]);
    const signed = Buffer.concat([authenticatorData, sha256(clientData)]);
    return {
      ...{ id: this.id, rawId: this.id, type: 'public-key' as const, clientExtensionResults: {} },
      response: {
        clientDataJSON: base64url(Buffer.from(clientData)),
        authenticatorData: base64url(authenticatorData),
        signature: base64url(sign('sha256', signed, this.key)),
        userHandle: base64url(userHandle(this.userId)),
      },
    };
  }
}
