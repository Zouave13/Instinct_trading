import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}
function inV4(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split("/") as [string, string];
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}
const V4_BLOCKED = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
  "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"
];

function expandV6(ip: string): number[] {
  let addr = ip.toLowerCase().split("%")[0]!;
  let tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (v4) {
    const n = v4ToInt(v4[1]!);
    tail = [(n >>> 16) & 0xffff, n & 0xffff];
    addr = addr.slice(0, -v4[1]!.length) + "0:0";
  }
  const [head, rest] = addr.split("::") as [string, string | undefined];
  const h = head ? head.split(":").filter(Boolean) : [];
  const r = rest ? rest.split(":").filter(Boolean) : [];
  const fill = rest !== undefined ? Array(8 - h.length - r.length).fill("0") : [];
  const groups = [...h, ...fill, ...r].map((g) => parseInt(g, 16));
  if (tail.length) {
    groups[6] = tail[0]!;
    groups[7] = tail[1]!;
  }
  return groups;
}

/** Vrai si l'adresse IP est privée, locale, réservée, multicast ou de documentation (IPv4 et IPv6). */
export function isBlockedAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return V4_BLOCKED.some((c) => inV4(ip, c)) || ip === "255.255.255.255";
  if (fam !== 6) return true;
  const g = expandV6(ip);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;
  const allZero = g.slice(0, 7).every((x) => x === 0);
  if (allZero && (g[7] === 0 || g[7] === 1)) return true; // :: et ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    // IPv4-mapped / IPv4-compatible : contrôle de l'IPv4 embarquée
    const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
    return isBlockedAddress(v4);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) return isBlockedAddress(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`); // NAT64
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1]! < 0x200) return true; // 2001::/23 (Teredo, ORCHID, etc.)
  if (g[0] === 0x2002) return true; // 6to4
  return false;
}

export class SsrfError extends Error {}

export type Resolver = (hostname: string) => Promise<{ address: string; family: 4 | 6 }[]>;

const systemResolver: Resolver = async (hostname) => (await lookup(hostname, { all: true, verbatim: true })) as { address: string; family: 4 | 6 }[];

/**
 * Résout le nom et vérifie TOUTES les adresses obtenues (pas seulement la première) ; l'adresse retournée
 * est ensuite épinglée pour la connexion (pas de seconde résolution exploitable par DNS rebinding).
 */
export async function resolveSafe(hostname: string, allowPrivate: boolean, resolver: Resolver = systemResolver): Promise<{ address: string; family: 4 | 6 }> {
  if (hostname === "localhost" && !allowPrivate) throw new SsrfError("Destination locale refusée");
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const direct = isIP(bare);
  const addrs = direct ? [{ address: bare, family: direct as 4 | 6 }] : await resolver(bare);
  if (addrs.length === 0) throw new SsrfError("Résolution DNS vide");
  if (!allowPrivate) {
    for (const a of addrs) if (isBlockedAddress(a.address)) throw new SsrfError("Destination privée, locale ou réservée refusée");
  }
  return addrs[0]!;
}
