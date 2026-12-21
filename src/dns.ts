import { assertManagedRecord } from "./names.ts";
import { exec } from "./exec.ts";

const API = "https://api.cloudflare.com/client/v4";
const KEYCHAIN_SERVICE = "mc-cloudflare";

type DnsRecord = { id: string; name: string; type: string; content: string };
type Request = (url: string, init: RequestInit) => Promise<Response>;

export type Dns = {
  find(record: string): Promise<DnsRecord[]>;
  set(record: string, ip: string): Promise<void>;
  remove(record: string): Promise<void>;
};

export async function readToken(): Promise<string> {
  const token = await exec(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]).catch(() => "");
  if (!token.trim()) {
    throw new Error(
      `no Cloudflare token in the Keychain: add one with\n  security add-generic-password -s ${KEYCHAIN_SERVICE} -a mc -w`,
    );
  }
  return token.trim();
}

const parentOf = (domain: string): string => domain.slice(domain.indexOf(".") + 1);

export function createDns(token: string, domain: string, request: Request = fetch): Dns {
  async function call<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await request(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "mc-cli" },
      ...(body && { body: JSON.stringify(body) }),
    });
    const reply = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      result?: T;
      errors?: { code: number; message: string }[];
    };
    if (!response.ok || !reply.success) {
      const reasons = reply.errors?.map((error) => `${error.message} (${error.code})`).join(", ");
      throw new Error(`Cloudflare ${method} failed: ${reasons || `HTTP ${response.status}`}`);
    }
    return reply.result as T;
  }

  async function findZone(): Promise<string> {
    for (let zone = parentOf(domain); zone.includes("."); zone = parentOf(zone)) {
      const zones = await call<{ id: string; name: string }[]>("GET", `/zones?name=${zone}`);
      const match = zones.find((entry) => entry.name === zone);
      if (match) return match.id;
    }
    throw new Error(`the Cloudflare token cannot see the zone that ${domain} belongs to`);
  }

  let zone: Promise<string> | undefined;
  const records = async (): Promise<string> => `/zones/${await (zone ??= findZone())}/dns_records`;

  async function find(record: string): Promise<DnsRecord[]> {
    assertManagedRecord(domain, record);
    const found = await call<DnsRecord[]>("GET", `${await records()}?type=A&name=${record}`);
    return found.filter((entry) => entry.name === record && entry.type === "A");
  }

  async function removeAll(entries: DnsRecord[]): Promise<void> {
    for (const entry of entries) {
      assertManagedRecord(domain, entry.name);
      await call("DELETE", `${await records()}/${entry.id}`);
    }
  }

  return {
    find,
    async set(record, ip) {
      const [first, ...extra] = await find(record);
      const body = { type: "A", name: assertManagedRecord(domain, record), content: ip, ttl: 60, proxied: false };
      if (first) await call("PUT", `${await records()}/${first.id}`, body);
      else await call("POST", await records(), body);
      await removeAll(extra);
    },
    async remove(record) {
      await removeAll(await find(record));
    },
  };
}
