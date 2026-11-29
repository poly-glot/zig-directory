import { assertEquals } from "jsr:@std/assert@^1";
import { isPublicIpAddress } from "./ip-address.ts";

const PUBLIC = [
  "1.2.3.4",
  "8.8.8.8",
  "100.63.255.255",
  "100.128.0.1",
  "172.15.255.255",
  "172.32.0.1",
  "198.17.255.255",
  "198.20.0.1",
  "223.255.255.255",
  "2001:4860:4860::8888",
  "2001:db9::1",
  "::ffff:8.8.8.8",
  "::ffff:808:808",
  "64:ff9b::808:808",
  "64:ff9b::8.8.8.8",
];

const NOT_PUBLIC = [
  "0.0.0.0",
  "10.244.0.1",
  "100.64.0.1",
  "100.127.255.255",
  "127.0.0.1",
  "169.254.10.10",
  "172.16.0.1",
  "172.31.255.254",
  "192.0.2.1",
  "192.168.1.1",
  "198.18.0.1",
  "198.19.255.255",
  "198.51.100.7",
  "203.0.113.9",
  "224.0.0.1",
  "255.255.255.255",
  "::",
  "::1",
  "0:0:0:0:0:0:0:1",
  "::10.0.0.1",
  "::ffff:10.0.0.1",
  "::ffff:127.0.0.1",
  "::ffff:a00:1",
  "::ffff:0a00:0001",
  "::ffff:7f00:1",
  "0:0:0:0:0:ffff:10.0.0.1",
  "64:ff9b::a00:1",
  "64:ff9b::10.0.0.1",
  "2001:db8::1",
  "2001:0DB8:ffff::1",
  "fc00::1",
  "fd00::1",
  "fe80::1",
  "febf::1",
  "ff02::1",
  "fe80::1%eth0",
  "01.2.3.4",
  "1.2.3",
  "1.2.3.4.5",
  "not-an-address:1",
  "unknown",
  "",
];

Deno.test("an address is public only outside every reserved, private and documentation range", () => {
  for (const address of PUBLIC) {
    assertEquals(isPublicIpAddress(address), true, address);
  }
  for (const address of NOT_PUBLIC) {
    assertEquals(isPublicIpAddress(address), false, address);
  }
});
