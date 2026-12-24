import { describe, expect, it } from 'vitest';

import {
  clearCodeCookie,
  CODE_COOKIE_NAME,
  keepsItsPlace,
  readCodeCookie,
  readCreatorCode,
  readTrackingTag,
  serializeCodeCookie,
  withCodeCookie,
  type AppliedCode,
} from './applied-code';

const link = (code: string, tag: string | null = null): AppliedCode => ({
  code,
  source: 'link',
  tag,
});
const typed = (code: string): AppliedCode => ({ code, source: 'typed', tag: null });
/** What the browser sends back for a Set-Cookie value. */
const sent = (setCookie: string) => setCookie.split(';')[0] ?? '';

describe('a creator code as people write it (plan 6.2)', () => {
  it('is read whatever its case', () => {
    expect(readCreatorCode('maya')).toBe('MAYA');
    expect(readCreatorCode('  Maya_99 ')).toBe('MAYA_99');
  });

  it('is nothing that could not be one', () => {
    const wrong = [
      null,
      undefined,
      '',
      'ab',
      'x'.repeat(21),
      'ma ya',
      'maya!',
      'måya',
      '<b>',
      'ß99',
    ];
    for (const raw of wrong) expect(readCreatorCode(raw), String(raw)).toBeNull();
  });

  it('comes with a tag of its own case, or none', () => {
    expect(readTrackingTag('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    for (const raw of [null, undefined, '', 'a b', 'x'.repeat(65), 'é', 'a;b']) {
      expect(readTrackingTag(raw), String(raw)).toBeNull();
    }
  });
});

describe('the code cookie (plan 6.1 step 1)', () => {
  it('comes back as it was set: from a link, with or without a tag, or typed', () => {
    for (const applied of [link('MAYA', 'video-12'), link('MAYA'), typed('MAYA_99')]) {
      expect(readCodeCookie(sent(serializeCodeCookie(applied, null)))).toEqual(applied);
    }
  });

  it('is a host cookie no script reads, lasting until the browser closes unless told otherwise', () => {
    expect(serializeCodeCookie(link('MAYA', 'x'), null)).toBe(
      '__Host-sp_code=MAYA.x; Path=/; HttpOnly; Secure; SameSite=Lax',
    );
    expect(serializeCodeCookie(typed('MAYA'), 86_400)).toBe(
      '__Host-sp_code=MAYA; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax',
    );
    expect(clearCodeCookie()).toBe(
      '__Host-sp_code=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('never carries anything but a code and a tag', () => {
    expect(() => serializeCodeCookie(typed('maya; Domain=evil.example'), null)).toThrow();
    expect(() => serializeCodeCookie(link('MAYA', 'x; Max-Age=9'), null)).toThrow();
  });

  it('is ignored when it is not one of ours, or there twice', () => {
    for (const value of ['', 'maya', 'MA', 'MAYA!', '.x', `${'X'.repeat(21)}.`]) {
      expect(readCodeCookie(`${CODE_COOKIE_NAME}=${value}`), value).toBeNull();
    }
    expect(readCodeCookie(null)).toBeNull();
    expect(readCodeCookie(`${CODE_COOKIE_NAME}=MAYA; ${CODE_COOKIE_NAME}=ALEX`)).toBeNull();
    // A tag that is not one of ours is dropped; the code still counts.
    expect(readCodeCookie(`${CODE_COOKIE_NAME}=MAYA.a b`)).toEqual(link('MAYA'));
  });

  it('takes its place among the browser’s other cookies', () => {
    const before = `sp_theme=dark; ${CODE_COOKIE_NAME}=ALEX.; __Host-sp_session=abc=`;
    const after = withCodeCookie(before, link('MAYA', 'intro'));
    expect(after).toBe('sp_theme=dark; __Host-sp_session=abc=; __Host-sp_code=MAYA.intro');
    expect(readCodeCookie(after)).toEqual(link('MAYA', 'intro'));
    expect(withCodeCookie(null, typed('MAYA'))).toBe('__Host-sp_code=MAYA');
  });
});

describe('which code keeps its place (T11)', () => {
  const maya = { code: 'MAYA', creatorId: 'maya' };
  const alex = { code: 'ALEX', creatorId: 'alex' };
  const mayaOld = { code: 'MAYA_OLD', creatorId: 'maya' };

  it('keeps one a link applied, whatever another streamer’s link or a typed code brings', () => {
    expect(keepsItsPlace({ ...maya, source: 'link' }, alex)).toBe(true);
  });

  it('gives way to another code of the same streamer, and to the same link again', () => {
    expect(keepsItsPlace({ ...maya, source: 'link' }, mayaOld)).toBe(false);
    expect(keepsItsPlace({ ...maya, source: 'link' }, maya)).toBe(false);
  });

  it('gives a typed code up to any, and has nothing to keep without one', () => {
    expect(keepsItsPlace({ ...maya, source: 'typed' }, alex)).toBe(false);
    expect(keepsItsPlace(null, alex)).toBe(false);
  });
});
