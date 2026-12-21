import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { collect, formatRows } from "../src/commands/ls.ts";
import { createLocal } from "../src/commands/new.ts";
import { parseConfig } from "../src/config.ts";
import { downloadJar, latestStable } from "../src/paper.ts";
import { estimateCost } from "../src/pricing.ts";
import { enforceProperties, readProperties } from "../src/properties.ts";
import { hostKeyFrom } from "../src/remote.ts";
import { CONFIG, createWorld, HOST_KEY } from "./fakes.ts";

const JAR = "pretend jar";
const SHA = new Bun.CryptoHasher("sha256").update(JAR).digest("hex");
const URL_BASE = "https://fill-data.papermc.io/v1/objects";

function mockWeb(sha256 = SHA) {
  const build = (id: number, channel: string) => ({
    id,
    channel,
    downloads: { "server:default": { name: "x", url: `${URL_BASE}/${id}.jar`, size: JAR.length, checksums: { sha256 } } },
  });
  return spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith(URL_BASE)) return new Response(JAR);
    if (url.endsWith("/builds")) return Response.json([build(5, "STABLE"), build(9, "STABLE"), build(12, "BETA")]);
    if (url.includes("/lookup/name/")) return Response.json({ id: "853c80ef3c3749fdaa49938b674adae6", name: "jeb_" });
    return Response.json({ version: { java: { version: { minimum: 25 } } } });
  }) as unknown as typeof fetch);
}

let web: ReturnType<typeof mockWeb> | undefined;
afterEach(() => web?.mockRestore());

describe("new", () => {
  test("creates a whitelisted server from the newest stable build", async () => {
    web = mockWeb();
    const world = await createWorld();
    const config = await createLocal(world.ctx, "survival", { allow: ["jeb_"], acceptEula: () => true });
    expect(config).toEqual({ ...CONFIG, build: 9, jar: "paper-26.3-9.jar" });
    expect((await readdir(world.directory)).sort()).toEqual([
      "eula.txt",
      "mc.json",
      "paper-26.3-9.jar",
      "server.properties",
      "start.sh",
      "whitelist.json",
    ]);
    expect(await Bun.file(join(world.directory, "whitelist.json")).json()).toEqual([
      { uuid: "853c80ef-3c37-49fd-aa49-938b674adae6", name: "jeb_" },
    ]);
  });

  test("leaves nothing behind on a bad checksum", async () => {
    web = mockWeb("0".repeat(64));
    const world = await createWorld();
    expect(createLocal(world.ctx, "survival", { allow: [], acceptEula: () => true })).rejects.toThrow("checksum mismatch");
    await Bun.sleep(20);
    expect(await readdir(join(world.home, "servers"))).toEqual([".incoming"]);
    expect(await readdir(join(world.home, "servers/.incoming/survival"))).toEqual([]);
  });

  test("does nothing without EULA acceptance or over an existing server", async () => {
    web = mockWeb();
    const world = await createWorld();
    expect(createLocal(world.ctx, "survival", { allow: [], acceptEula: () => false })).rejects.toThrow("EULA was not accepted");
    expect(web).not.toHaveBeenCalled();
    await world.addLocal();
    expect(createLocal(world.ctx, "survival", { allow: [], acceptEula: () => true })).rejects.toThrow("already exists");
  });

  test("refuses to download from outside PaperMC", async () => {
    web = mockWeb();
    const build = await latestStable("26.3");
    expect(downloadJar({ ...build, url: "https://evil.example/x.jar" }, "/dev/null")).rejects.toThrow("refusing to download");
  });
});

describe("config", () => {
  test("rejects values that would end up in a unit file", () => {
    expect(parseConfig(CONFIG)).toEqual(CONFIG);
    for (const change of [{ jar: "a.jar; rm -rf /" }, { jar: "../a.jar" }, { heap: 7 }, { heap: "5G" }, { size: "toString" }, { region: "us" }, { java: "25 x" }]) {
      expect(() => parseConfig({ ...CONFIG, ...change })).toThrow();
    }
  });

  test("keeps a strong RCON password and replaces a weak one", () => {
    const first = enforceProperties("rcon.password=hunter2\nmotd=a=b\n");
    expect(readProperties(first)["rcon.password"]).not.toBe("hunter2");
    expect(readProperties(first).motd).toBe("a=b");
    expect(enforceProperties(first)).toBe(first);
  });

  test("only reads a complete ed25519 host key", () => {
    expect(hostKeyFrom(`noise\r\n${HOST_KEY} root@ip\r\n`)).toBe(HOST_KEY);
    expect(hostKeyFrom(HOST_KEY.slice(0, -1))).toBeUndefined();
    expect(hostKeyFrom("")).toBeUndefined();
  });
});

describe("ls", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

  test("estimates cost from uptime and disk age", () => {
    const server = { region: "canada", type: "m8g.large", launchedAt: hoursAgo(10), createdAt: hoursAgo(730) } as const;
    expect(estimateCost({ ...server, running: true }, now)).toBeCloseTo(10 * 0.10506 + 2.64, 4);
    expect(estimateCost({ ...server, running: false }, now)).toBeCloseTo(2.64, 4);
  });

  test("lists live servers from every region, local ones and orphans", async () => {
    const world = await createWorld();
    await world.addLocal();
    const id = world.regions.india.addServer("creative");
    Object.assign(world.regions.india.instances.get(id)!, { launchedAt: hoursAgo(26), createdAt: hoursAgo(26) });
    world.regions.canada.addServer("sleepy", "stopped");
    world.regions.canada.addServer("ghost", "terminated");
    const { rows, orphans } = await collect(world.ctx, now);
    expect(rows.map(({ name, region, state, uptime, players }) => [name, region, state, uptime, players])).toEqual([
      ["sleepy", "canada", "stopped", "-", "-"],
      ["creative", "india", "running", "1d 2h", "2/20"],
      ["survival", "-", "local", "-", "-"],
    ]);
    expect(rows[1]!.address).toBe("creative.mc.example.com (3.3.3.3)");
    expect(orphans.map((orphan) => orphan.id).sort()).toEqual(["key-ghost", "sg-ghost"]);
    expect(formatRows(rows).split("\n")).toHaveLength(4);
  });

  test("fails instead of hiding a region it cannot read", async () => {
    const world = await createWorld();
    world.regions.india.failOn.set("DescribeInstances", new Error("denied"));
    expect(collect(world.ctx)).rejects.toThrow("denied");
  });
});
