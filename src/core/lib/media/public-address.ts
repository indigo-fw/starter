import { BlockList, isIP } from 'node:net';

// Conservative download policy: special-purpose ranges are not media origins.
// Sources and intentionally excluded globally reachable exceptions: DOWNLOAD_NOTES.md.
const deniedV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  deniedV4.addSubnet(address, prefix, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const deniedV6 = new BlockList();
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  deniedV6.addSubnet(address, prefix, 'ipv6');

/** Public unicast only; IPv4-mapped, translation and scoped IPv6 forms are excluded. */
export function isPublicDownloadAddress(address: string): boolean {
  if (address.includes('%')) return false;
  const family = isIP(address);
  if (family === 4) return !deniedV4.check(address, 'ipv4');
  if (family === 6)
    return globalV6.check(address, 'ipv6') && !deniedV6.check(address, 'ipv6');
  return false;
}
