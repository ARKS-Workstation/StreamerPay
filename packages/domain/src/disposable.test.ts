import { describe, expect, it } from 'vitest';

import { DISPOSABLE_DOMAINS } from './disposable-domains';
import { isDisposableEmail } from './disposable';

/** Where people really have their mail, and the services that forward to it to hide an address. */
const REAL = [
  'gmail.com googlemail.com outlook.com hotmail.com live.com msn.com hotmail.co.uk hotmail.se',
  'yahoo.com yahoo.co.uk yahoo.co.jp ymail.com aol.com icloud.com me.com mac.com',
  'proton.me protonmail.com pm.me tutanota.com tuta.com fastmail.com hey.com zoho.com mail.com',
  'gmx.com gmx.de gmx.net web.de t-online.de freenet.de posteo.de mailbox.org',
  'orange.fr free.fr laposte.net wanadoo.fr sfr.fr libero.it virgilio.it tiscali.it',
  'telia.com comhem.se bredband.net spray.se online.no ziggo.nl kpnmail.nl planet.nl',
  'wp.pl o2.pl onet.pl interia.pl seznam.cz centrum.cz abv.bg ukr.net',
  'comcast.net verizon.net att.net sbcglobal.net cox.net btinternet.com sky.com shaw.ca',
  'uol.com.br bol.com.br terra.com.br rediffmail.com naver.com daum.net qq.com 163.com 126.com',
  'yandex.ru yandex.com mail.ru rambler.ru bigpond.com xtra.co.nz',
  'privaterelay.appleid.com duck.com mozmail.com simplelogin.com anonaddy.com addy.io',
].flatMap((line) => line.split(' '));

describe('throwaway email addresses (plan 9.5, T57)', () => {
  it('knows a throwaway service, whatever the case, and every name under one', () => {
    for (const address of [
      'viewer@mailinator.com',
      'Viewer@MAILINATOR.com',
      'viewer@anything.mailinator.com',
      'viewer@guerrillamail.com',
      'viewer@10minutemail.com',
      'viewer@yopmail.com',
    ]) {
      expect(isDisposableEmail(address), address).toBe(true);
    }
  });

  it('takes no real provider, or a forwarding service, for one', () => {
    expect(REAL.filter((domain) => isDisposableEmail(`viewer@${domain}`))).toEqual([]);
    // Only whole names count: these merely look like one.
    for (const domain of ['mailinator-shop.com', 'mailinator.com.example', 'com', 'example.com']) {
      expect(isDisposableEmail(`viewer@${domain}`), domain).toBe(false);
    }
  });

  it('holds a full list of plain domains', () => {
    const domains = DISPOSABLE_DOMAINS.trim().split('\n');
    expect(domains.length).toBeGreaterThan(10_000);
    expect(new Set(domains).size).toBe(domains.length);
    expect(domains.filter((domain) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))).toEqual([]);
  });
});
