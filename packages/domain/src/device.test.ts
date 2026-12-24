import { describe, expect, it } from 'vitest';

import {
  DEVICE_COOKIE_NAME,
  deviceHash,
  newDeviceId,
  readDeviceCookie,
  serializeDeviceCookie,
} from './device';

describe('the first-party device ID (plan 10.6)', () => {
  it('is 128 random bits, new each time, and is stored only as a hash', () => {
    const ids = Array.from({ length: 50 }, newDeviceId);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) {
      expect(Buffer.from(id, 'base64url')).toHaveLength(16);
      expect(deviceHash(id)).toMatch(/^[0-9a-f]{64}$/);
      expect(deviceHash(id)).toBe(deviceHash(id));
    }
    expect(new Set(ids.map(deviceHash)).size).toBe(50);
  });

  it('goes out in a host-only cookie no script reads, for the time it is given', () => {
    const id = newDeviceId();
    expect(serializeDeviceCookie(id, 60)).toBe(
      `__Host-sp_device=${id}; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(readDeviceCookie(`a=b; ${DEVICE_COOKIE_NAME}=${id}`)).toBe(id);
  });

  it('takes nothing that is not an ID of ours', () => {
    const id = newDeviceId();
    for (const header of [
      null,
      '',
      'sp_device=x',
      `${DEVICE_COOKIE_NAME}=`,
      `${DEVICE_COOKIE_NAME}=maya@example.com`,
      `${DEVICE_COOKIE_NAME}=${id}x`,
      // Twice: not from a browser that kept the prefix's rules.
      `${DEVICE_COOKIE_NAME}=${id}; ${DEVICE_COOKIE_NAME}=${id}`,
    ]) {
      expect(readDeviceCookie(header), String(header)).toBeNull();
    }
    expect(() => serializeDeviceCookie('x; Domain=example.com', 60)).toThrow('not a device ID');
    expect(() => deviceHash('')).toThrow('not a device ID');
  });
});
