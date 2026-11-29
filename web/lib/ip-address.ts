import { isIP } from "node:net";

const IPV4_BYTES = 4;
const IPV6_GROUPS = 8;
const EMBEDDED_IPV4_AT = 12;

type Bytes = readonly number[];

interface Range {
  prefix: Bytes;
  bits: number;
}

const NON_PUBLIC_IPV4: readonly Range[] = [
  { prefix: [0], bits: 8 },
  { prefix: [10], bits: 8 },
  { prefix: [100, 64], bits: 10 },
  { prefix: [127], bits: 8 },
  { prefix: [169, 254], bits: 16 },
  { prefix: [172, 16], bits: 12 },
  { prefix: [192, 0, 2], bits: 24 },
  { prefix: [192, 168], bits: 16 },
  { prefix: [198, 18], bits: 15 },
  { prefix: [198, 51, 100], bits: 24 },
  { prefix: [203, 0, 113], bits: 24 },
  { prefix: [224], bits: 3 },
];

const NON_PUBLIC_IPV6: readonly Range[] = [
  { prefix: [0x20, 0x01, 0x0d, 0xb8], bits: 32 },
  { prefix: [0xfc], bits: 7 },
  { prefix: [0xfe, 0x80], bits: 10 },
  { prefix: [0xff], bits: 8 },
];

const EMBEDS_IPV4: readonly Range[] = [
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96 },
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], bits: 96 },
  { prefix: [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96 },
];

function inRange(address: Bytes, { prefix, bits }: Range): boolean {
  for (let bit = 0; bit < bits; bit += 8) {
    const index = bit / 8;
    const kept = Math.min(8, bits - bit);
    const mask = (0xff << (8 - kept)) & 0xff;
    if ((address[index] & mask) !== ((prefix[index] ?? 0) & mask)) return false;
  }

  return true;
}

function inAny(address: Bytes, ranges: readonly Range[]): boolean {
  return ranges.some((range) => inRange(address, range));
}

function ipv4Bytes(address: string): number[] {
  return address.split(".").map(Number);
}

function groupBytes(groups: readonly string[]): number[] {
  return groups.flatMap((group) => {
    const value = parseInt(group, 16);

    return [value >> 8, value & 0xff];
  });
}

function ipv6Bytes(address: string): number[] {
  const lastColon = address.lastIndexOf(":");
  const tail = address.slice(lastColon + 1);
  const dotted = tail.includes(".") ? ipv4Bytes(tail) : [];
  const hex = dotted.length > 0 ? address.slice(0, lastColon + 1) : address;

  const [head, rest] = hex.split("::");
  const leading = groupBytes(head.split(":").filter(Boolean));
  const trailing = [
    ...groupBytes((rest ?? "").split(":").filter(Boolean)),
    ...dotted,
  ];
  const zeros = IPV6_GROUPS * 2 - leading.length - trailing.length;

  return [...leading, ...new Array<number>(zeros).fill(0), ...trailing];
}

function isPublicIpv4(address: Bytes): boolean {
  return !inAny(address, NON_PUBLIC_IPV4);
}

export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === IPV4_BYTES) return isPublicIpv4(ipv4Bytes(address));

  const bytes = ipv6Bytes(address);
  if (inAny(bytes, EMBEDS_IPV4)) {
    return isPublicIpv4(bytes.slice(EMBEDDED_IPV4_AT));
  }

  return !inAny(bytes, NON_PUBLIC_IPV6);
}
