import { describe, expect, test } from "bun:test";
import { createDns } from "../src/dns.ts";
import { assertManagedRecord, assertName, recordFor } from "../src/names.ts";

const TOKEN = "secret-token";
const DOMAIN = "mc.example.com";

function fakeCloudflare(records: { id: string; name: string; type: string; content: string }[], succeed = true, zone = "example.com") {
  const calls: { method: string; url: string; body?: any }[] = [];
  const request = async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url, body: init.body && JSON.parse(init.body as string) });
    if (!succeed) return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
    if (url.includes("/zones?")) return Response.json({ success: true, result: url.endsWith(`=${zone}`) ? [{ id: "zone", name: zone }] : [] });
    return Response.json({ success: true, result: init.method === "GET" ? records : {} });
  };
  return { calls, dns: createDns(TOKEN, DOMAIN, request), writes: () => calls.filter((call) => call.method !== "GET") };
}

describe("names", () => {
  test.each(["survival", "a", "a1", "my-server", "x".repeat(63)])("accepts %s", (name) => {
    expect(assertName(name)).toBe(name);
    expect(recordFor(DOMAIN, name)).toBe(`${name}.mc.example.com`);
  });

  test.each(["", "-a", "a-", "A", "a.b", "a_b", "a b", "../x", "a/b", "x".repeat(64), "a\n", "*", "é"])("rejects %j", (name) => {
    expect(() => assertName(name)).toThrow("invalid name");
  });
});

describe("DNS guard", () => {
  test.each([
    "example.com",
    "www.example.com",
    "mc.example.com",
    ".mc.example.com",
    "*.mc.example.com",
    "a.b.mc.example.com",
    "survival.mc.example.com.evil.com",
    "survival.mc.example.com.",
    "survivalmc.example.com",
    "SURVIVAL.mc.example.com",
  ])("refuses %s", async (record) => {
    expect(() => assertManagedRecord(DOMAIN, record)).toThrow("refusing to touch DNS record");
    const { dns, calls } = fakeCloudflare([]);
    expect(dns.find(record)).rejects.toThrow("refusing");
    expect(dns.set(record, "1.2.3.4")).rejects.toThrow("refusing");
    expect(dns.remove(record)).rejects.toThrow("refusing");
    await Bun.sleep(0);
    expect(calls).toHaveLength(0);
  });

  test("never deletes a record the API returned under another name", async () => {
    const { dns, writes } = fakeCloudflare([{ id: "1", name: "example.com", type: "A", content: "1.1.1.1" }]);
    await dns.remove("survival.mc.example.com");
    expect(writes()).toHaveLength(0);
  });
});

describe("DNS zone", () => {
  test("is found above the domain, but is never the domain itself", async () => {
    const { dns } = fakeCloudflare([], true, "mc.example.com");
    await expect(dns.find("survival.mc.example.com")).rejects.toThrow("cannot see the zone");
  });
});

describe("DNS records", () => {
  const record = "survival.mc.example.com";

  test("creates an unproxied A record with a 60 second TTL", async () => {
    const { dns, writes } = fakeCloudflare([]);
    await dns.set(record, "1.2.3.4");
    expect(writes()).toEqual([
      {
        method: "POST",
        url: "https://api.cloudflare.com/client/v4/zones/zone/dns_records",
        body: { type: "A", name: record, content: "1.2.3.4", ttl: 60, proxied: false },
      },
    ]);
  });

  test("updates an existing record and removes duplicates", async () => {
    const { dns, writes } = fakeCloudflare([
      { id: "1", name: record, type: "A", content: "1.1.1.1" },
      { id: "2", name: record, type: "A", content: "2.2.2.2" },
    ]);
    await dns.set(record, "1.2.3.4");
    expect(writes().map(({ method, url }) => [method, url.split("/").at(-1)])).toEqual([
      ["PUT", "1"],
      ["DELETE", "2"],
    ]);
  });

  test("errors never contain the token", async () => {
    const { dns } = fakeCloudflare([], false);
    const error = await dns.set(record, "1.2.3.4").catch((error: Error) => error);
    expect(String(error)).toContain("Authentication error (10000)");
    expect(String(error)).not.toContain(TOKEN);
  });
});
