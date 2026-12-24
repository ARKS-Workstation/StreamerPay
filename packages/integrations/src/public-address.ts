import { BlockList, isIP, type IPVersion } from 'node:net';

/**
 * Which addresses are out on the public internet, for a worker that goes where strangers point it
 * (plan 10.2, AT-41). All others are out of bounds: this machine, the networks around it, and the
 * cloud's metadata service, which hands credentials to whoever asks from inside. From IANA's
 * registries of special-purpose addresses.
 */

function subnets(family: IPVersion, ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [address = '', bits] = range.split('/');
    list.addSubnet(address, Number(bits), family);
  }
  return list;
}

const NOT_PUBLIC_V4 = subnets('ipv4', [
  '0.0.0.0/8', // this machine
  '10.0.0.0/8', // private
  '100.64.0.0/10', // behind a carrier's NAT; Alibaba Cloud's metadata
  '127.0.0.0/8', // loopback
  '168.63.129.16/32', // Azure's own services, in the middle of public space
  '169.254.0.0/16', // link-local; the metadata of every large cloud
  '172.16.0.0/12', // private
  '192.0.0.0/24', // protocol assignments; Oracle Cloud's metadata
  '192.0.2.0/24', // documentation
  '192.88.99.0/24', // 6to4 relays
  '192.168.0.0/16', // private
  '198.18.0.0/15', // benchmarks
  '198.51.100.0/24', // documentation
  '203.0.113.0/24', // documentation
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved, and broadcast
]);

/**
 * The only part of IPv6 that is given out. Outside it are the loopback, link-local and private
 * addresses, and the ways to write an IPv4 address as one of IPv6: mapped, compatible and NAT64.
 */
const GIVEN_OUT_V6 = subnets('ipv6', ['2000::/3']);

const NOT_PUBLIC_V6 = subnets('ipv6', [
  '2001::/23', // protocol assignments: Teredo, which holds an IPv4 address, and benchmarks
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4, which holds an IPv4 address
  '3fff::/20', // documentation
]);

/** Whether this is an address (not a name) that the public internet reaches. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !NOT_PUBLIC_V4.check(address, 'ipv4');
    case 6:
      // A zone, as in `fe80::1%eth0`, is one of this machine's own interfaces.
      return (
        !address.includes('%') &&
        GIVEN_OUT_V6.check(address, 'ipv6') &&
        !NOT_PUBLIC_V6.check(address, 'ipv6')
      );
    default:
      return false;
  }
}
