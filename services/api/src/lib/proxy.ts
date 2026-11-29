/**
 * Which connecting addresses are trusted as a reverse proxy (security review of the relay, finding 7). Trusting by
 * hop count alone believes X-Forwarded-For from anyone who reaches the port directly; this trusts a hop only when
 * the address it came from is a known proxy: loopback (a tunnel on this machine) or an address listed exactly.
 */
const LOOPBACK = (a: string) =>
  a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a) || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(a);

export function proxyTrust(from: string, hops: number): (address: string, hop: number) => boolean {
  const list = from
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const loopback = list.includes("loopback");
  const exact = new Set(list.filter((x) => x !== "loopback"));
  return (address, hop) => {
    if (hop >= hops) return false;
    const a = address.toLowerCase();
    return (loopback && LOOPBACK(a)) || exact.has(a) || exact.has(a.replace(/^::ffff:/, ""));
  };
}
