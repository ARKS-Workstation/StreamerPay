import { describe, expect, it } from 'vitest';

import { isPublicAddress } from './public-address';

describe('which addresses are public (plan 10.2, AT-41)', () => {
  it('takes what the internet reaches, up to the edges of what it does not', () => {
    for (const address of [
      '1.1.1.1',
      '8.8.8.8',
      '9.255.255.255',
      '11.0.0.0',
      '100.63.255.255',
      '100.128.0.0',
      '126.255.255.255',
      '128.0.0.0',
      '168.63.129.15',
      '169.253.255.255',
      '169.255.0.0',
      '172.15.255.255',
      '172.32.0.0',
      '192.0.1.0',
      '192.167.255.255',
      '192.169.0.0',
      '198.17.255.255',
      '198.20.0.0',
      '223.255.255.255',
      '2001:200::1',
      '2001:4860:4860::8888',
      '2003::1',
      '2606:4700:4700::1111',
      '2a00:1450:4001:80b::200e',
      '3ffe:ffff::1',
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });

  it.each([
    ['this machine', ['0.0.0.0', '0.0.0.1', '0.255.255.255', '::']],
    ['loopback', ['127.0.0.1', '127.1.2.3', '127.255.255.255', '::1']],
    [
      'private networks',
      ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1', 'fc00::1'],
    ],
    ['link-local', ['169.254.0.1', '169.254.255.255', 'fe80::1', 'febf::1', 'fe80::1%eth0']],
    [
      'cloud metadata',
      [
        '169.254.169.254',
        '169.254.170.2',
        '100.100.100.200',
        '192.0.0.192',
        '168.63.129.16',
        'fd00:ec2::254',
        'fd20:ce::254',
      ],
    ],
    ['carrier NAT', ['100.64.0.0', '100.127.255.255']],
    ['documentation, benchmarks and relays', ['192.0.2.1', '198.51.100.7', '203.0.113.9']],
    ['more of the same', ['198.18.0.1', '198.19.255.255', '192.88.99.1', '2001:db8::1', '3fff::1']],
    ['multicast, reserved and broadcast', ['224.0.0.1', '239.255.255.255', '240.0.0.1', 'ff02::1']],
    ['broadcast', ['255.255.255.255']],
    ['old site-local, and IPv6 nobody gave out', ['fec0::1', '4000::1', '100::1', '5f00::1']],
  ])('refuses %s', (_name, addresses) => {
    for (const address of addresses) expect(isPublicAddress(address), address).toBe(false);
  });

  it('refuses IPv4 in every IPv6 clothing, whatever it holds', () => {
    for (const address of [
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:8.8.8.8',
      '0:0:0:0:0:ffff:0a00:0001',
      '::127.0.0.1', // compatible
      '::ffff:0:127.0.0.1', // translated
      '64:ff9b::169.254.169.254', // NAT64
      '64:ff9b:1::a9fe:a9fe', // NAT64 of a network's own
      '2002:7f00:1::', // 6to4
      '2002:a9fe:a9fe::1',
      '2001:0:a9fe:a9fe:0:0:0:1', // Teredo
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it('refuses what is not an address as DNS gives them', () => {
    for (const text of ['', 'localhost', 'example.com', '2130706433', '0x7f.1', '0177.0.0.1']) {
      expect(isPublicAddress(text), text).toBe(false);
    }
    for (const text of ['127.1', '1.1.1.1 ', ' 1.1.1.1', '[2606:4700::1111]', '1.1.1.1:80']) {
      expect(isPublicAddress(text), text).toBe(false);
    }
  });
});
