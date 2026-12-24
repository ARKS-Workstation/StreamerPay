import { createHash, randomBytes } from 'node:crypto';

import { readHostCookie } from './sessions';

/**
 * The first-party device ID (plan 10.6, 13): a random number in a cookie of ours. It tells a page
 * opened twice from two people, and a streamer's own browser from a viewer's; it says nothing
 * about who that is, and no other site ever sees it. Visits through a streamer's link use it only
 * while `DEVICE_ID_ON_VISITS` (@sp/config) says so.
 *
 * Only its hash is stored (`visits.device_hash`, and `account_sightings.value_hash` where the kind
 * is `device`): of 128 random bits a plain hash is enough, with no key to manage. Every place that
 * stores one uses `deviceHash`, so that a visit can be matched with an account's own browsers.
 */
export const DEVICE_COOKIE_NAME = '__Host-sp_device';

const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;

/** A fresh device ID. */
export function newDeviceId(): string {
  return randomBytes(16).toString('base64url');
}

/** The 64-hex SHA-256 that is stored instead of the ID. */
export function deviceHash(id: string): string {
  if (!DEVICE_ID.test(id)) throw new Error('not a device ID');
  return createHash('sha256').update(id, 'utf8').digest('hex');
}

/** A Set-Cookie value that gives a browser its device ID: `__Host-`, HttpOnly and Lax. */
export function serializeDeviceCookie(id: string, maxAgeSeconds: number): string {
  if (!DEVICE_ID.test(id)) throw new Error('not a device ID');
  return `${DEVICE_COOKIE_NAME}=${id}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

/** The device ID in a Cookie header, or null when there is none or it is not one of ours. */
export function readDeviceCookie(cookieHeader: string | null | undefined): string | null {
  const value = readHostCookie(cookieHeader, DEVICE_COOKIE_NAME);
  return value !== null && DEVICE_ID.test(value) ? value : null;
}
