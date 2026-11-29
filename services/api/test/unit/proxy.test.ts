import { describe, expect, it } from "vitest";
import { proxyTrust } from "../../src/lib/proxy";

describe("proxyTrust: a forwarded address is believed only from a known proxy", () => {
  const loop = proxyTrust("loopback", 1);
  it("trusts a tunnel on this machine for one hop", () => {
    for (const a of ["127.0.0.1", "127.5.6.7", "::1", "::ffff:127.0.0.1"]) expect(loop(a, 0)).toBe(true);
    expect(loop("127.0.0.1", 1)).toBe(false);
  });
  it("never trusts a direct connection from elsewhere, whatever it claims", () => {
    for (const a of ["203.0.113.9", "10.0.0.2", "::ffff:203.0.113.9", "2001:db8::1", "128.0.0.1"])
      expect(loop(a, 0)).toBe(false);
  });
  it("trusts exactly listed addresses, and nothing with zero hops", () => {
    const listed = proxyTrust("loopback, 10.0.0.2", 2);
    expect(listed("10.0.0.2", 0)).toBe(true);
    expect(listed("::ffff:10.0.0.2", 1)).toBe(true);
    expect(listed("10.0.0.3", 0)).toBe(false);
    expect(proxyTrust("loopback", 0)("127.0.0.1", 0)).toBe(false);
  });
});
