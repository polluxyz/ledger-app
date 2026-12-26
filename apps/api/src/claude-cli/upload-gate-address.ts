/** 排除不該由限制程式接觸的位址，再把已檢查的 IP 直接交給 TCP。 */
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { BlockList, createConnection, isIP } from 'node:net';
import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';

export const GATE_HOST = 'api.anthropic.com';
export const GATE_PORT = 443;

export interface GateUpstream {
  resolve(): Promise<readonly LookupAddress[]>;
  connect(address: LookupAddress): Socket;
}

function ipv4Reserved(): BlockList {
  const reserved = new BlockList();
  const ranges = [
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
  ] as const;
  for (const [address, bits] of ranges) reserved.addSubnet(address, bits, 'ipv4');
  return reserved;
}

function ipv6Reserved(): BlockList {
  const reserved = new BlockList();
  reserved.addSubnet('2001::', 23, 'ipv6');
  reserved.addSubnet('2001:db8::', 32, 'ipv6');
  reserved.addSubnet('2002::', 16, 'ipv6');
  reserved.addSubnet('3fff::', 20, 'ipv6');
  return reserved;
}

// 用全域單播的範圍先排除映射位址、轉譯位址、內網與多播。
let rules: { v4: BlockList; globalV6: BlockList; v6: BlockList } | undefined;

export function isPublicGateAddress({ address, family }: LookupAddress): boolean {
  if (address.includes('%') || isIP(address) !== family) return false;
  if (!rules) {
    const globalV6 = new BlockList();
    globalV6.addSubnet('2000::', 3, 'ipv6');
    rules = { v4: ipv4Reserved(), globalV6, v6: ipv6Reserved() };
  }
  if (family === 4) return !rules.v4.check(address, 'ipv4');
  return family === 6 && rules.globalV6.check(address, 'ipv6') && !rules.v6.check(address, 'ipv6');
}

async function resolvePublicAddresses(): Promise<readonly LookupAddress[]> {
  const addresses = await lookup(GATE_HOST, { all: true });
  const own = new BlockList();
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const local of interfaces ?? []) {
      own.addAddress(
        local.address.split('%')[0] ?? local.address,
        local.family === 'IPv4' ? 'ipv4' : 'ipv6',
      );
    }
  }
  // 即使查到本機網路介面的公開位址，也不能轉送。
  if (addresses.some(({ address, family }) => own.check(address, family === 4 ? 'ipv4' : 'ipv6')))
    return [];
  return addresses;
}

export const productionUpstream: GateUpstream = {
  resolve: resolvePublicAddresses,
  connect: ({ address, family }) =>
    createConnection({ host: address, family, port: GATE_PORT, allowHalfOpen: true }),
};
