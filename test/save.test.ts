import { describe, expect, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pull } from "../src/commands/pull.ts";
import { remove } from "../src/commands/rm.ts";
import { stop } from "../src/commands/stop.ts";
import { parseManifest, verifyCopy } from "../src/local.ts";
import { createWorld, deletions, type FakeRemote } from "./fakes.ts";

const RECORD = "survival.mc.example.com";

async function deployedWorld(state = "running") {
  const world = await createWorld();
  await world.addLocal();
  await world.addState();
  const id = world.regions.canada.addServer("survival", state);
  world.dns.records.set(RECORD, "3.3.3.3");
  return { ...world, id };
}

const BREAKAGES: [string, (remote: FakeRemote) => void][] = [
  ["the snapshot fails", (remote) => void (remote.failOn = "snapshot")],
  ["the checksum list fails", (remote) => void (remote.failOn = "manifest")],
  ["the download fails", (remote) => void (remote.failOn = "download")],
  ["a file arrives damaged", (remote) => void (remote.corrupt = true)],
  ["the server's copy has no world", (remote) => void delete remote.files["world/level.dat"]],
  ["the server's copy is empty", (remote) => void (remote.files = {})],
];

const UNCLEAN_STOP: (typeof BREAKAGES)[number] = [
  "Minecraft does not stop cleanly",
  (remote) => void (remote.failOn = "ctl stop"),
];

describe("pull", () => {
  test("swaps in the new copy and keeps the old one", async () => {
    const world = await deployedWorld();
    await pull(world.ctx, "survival");
    expect(await world.level()).toBe("cloud world");
    const old = join(world.home, "servers/.old/survival");
    const [copy] = await readdir(old);
    expect(await Bun.file(join(old, copy!, "world/level.dat")).text()).toBe("local world");
    expect(world.regions.canada.names()).not.toContain("StopInstances");
  });

  test("keeps only the last 3 older copies", async () => {
    const world = await deployedWorld();
    for (let round = 0; round < 6; round++) {
      world.remote.files["world/level.dat"] = `round ${round}`;
      await pull(world.ctx, "survival");
      await Bun.sleep(2);
    }
    const old = join(world.home, "servers/.old/survival");
    const copies = (await readdir(old)).sort();
    const levels = await Promise.all(copies.map((copy) => Bun.file(join(old, copy, "world/level.dat")).text()));
    expect(levels).toEqual(["round 2", "round 3", "round 4"]);
    expect(await world.level()).toBe("round 5");
  });

  test("works with no local copy", async () => {
    const world = await createWorld();
    await world.addState();
    world.regions.canada.addServer("survival");
    await pull(world.ctx, "survival");
    expect(await world.level()).toBe("cloud world");
  });

  test.each(BREAKAGES)("keeps the old copy when %s", async (_, breakIt) => {
    const world = await deployedWorld();
    breakIt(world.remote);
    const error = await pull(world.ctx, "survival").catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(await world.level()).toBe("local world");
    expect(await readdir(join(world.home, "servers/.incoming/survival"))).toEqual([]);
    expect(await readdir(join(world.home, "servers"))).not.toContain(".old");
  });

  test("starts a stopped server for the pull and stops it again, even on failure", async () => {
    for (const failOn of [undefined, "download"]) {
      const world = await deployedWorld("stopped");
      world.remote.failOn = failOn;
      await pull(world.ctx, "survival").catch(() => {});
      expect(world.regions.canada.names()).toContain("StartInstances");
      expect(world.regions.canada.instances.get(world.id)!.state).toBe("stopped");
    }
  });
});

describe("rm", () => {
  test("stops Minecraft, saves the world, then deletes everything", async () => {
    const world = await deployedWorld();
    await remove(world.ctx, "survival");
    expect(world.remote.commands.map((command) => command.split(" ").at(-1))).toEqual(["true", "stop", "snapshot", "manifest", "clean"]);
    expect(deletions(world.regions.canada)).toEqual(["TerminateInstances", "DeleteSecurityGroup", "DeleteKeyPair"]);
    expect(world.dns.records.size).toBe(0);
    expect(await world.level()).toBe("cloud world");
    expect(await readdir(join(world.home, "state"))).toEqual([]);
    for (const region of Object.values(world.regions)) expect(region.names().slice(-4)).toContain("DescribeVolumes");
  });

  test("reports a disk that outlives the server", async () => {
    const world = await deployedWorld();
    world.regions.canada.volumes.set("vol-left", { "managed-by": "mc", "mc-name": "survival" });
    await expect(remove(world.ctx, "survival")).rejects.toThrow("vol-left");
  });

  test.each([...BREAKAGES, UNCLEAN_STOP])(
    "deletes nothing when %s",
    async (_, breakIt) => {
      const world = await deployedWorld();
      breakIt(world.remote);
      const error = await remove(world.ctx, "survival").catch((error: Error) => error);
      expect(String(error)).toContain("nothing was deleted");
      expect(Object.values(world.regions).flatMap(deletions)).toEqual([]);
      expect(world.regions.canada.instances.get(world.id)!.state).toBe("running");
      expect(world.dns.records.get(RECORD)).toBe("3.3.3.3");
      expect(await world.level()).toBe("local world");
      expect(await Bun.file(join(world.home, "state/survival/id_ed25519")).exists()).toBe(true);
      expect(world.remote.commands.at(-1)).toBe("sudo /opt/mc/ctl start");
    },
  );

  test("deletes nothing when interrupted during the pull", async () => {
    const world = await deployedWorld();
    world.remote.download = async () => {
      world.interrupt.abort(new Error("interrupted"));
      world.ctx.signal.throwIfAborted();
    };
    const error = await remove(world.ctx, "survival").catch((error: Error) => error);
    expect(String(error)).toContain("interrupted");
    expect(deletions(world.regions.canada)).toEqual([]);
  });

  test("deletes nothing when the SSH key is missing", async () => {
    const world = await createWorld();
    world.regions.canada.addServer("survival", "stopped");
    expect(remove(world.ctx, "survival")).rejects.toThrow("is missing");
    await Bun.sleep(5);
    expect(deletions(world.regions.canada)).toEqual([]);
    expect(world.regions.canada.names()).not.toContain("StartInstances");
  });

  test("refuses when two instances share the name", async () => {
    const world = await deployedWorld();
    world.regions.india.addServer("survival");
    expect(remove(world.ctx, "survival")).rejects.toThrow("found 2 instances");
    await Bun.sleep(5);
    expect(Object.values(world.regions).flatMap(deletions)).toEqual([]);
  });

  test("reports leftovers and keeps the key when something cannot be deleted", async () => {
    const world = await deployedWorld();
    world.regions.canada.failOn.set("DeleteSecurityGroup", new Error("no permission"));
    const error = await remove(world.ctx, "survival").catch((error: Error) => error);
    expect(String(error)).toContain("the world is saved, but not everything was removed");
    expect(String(error)).toMatch(/canada {2}security-group {2}sg-survival/);
    expect(world.dns.records.size).toBe(0);
  });

  test("clears leftovers when the instance is already gone", async () => {
    const world = await deployedWorld("terminated");
    await remove(world.ctx, "survival");
    expect(deletions(world.regions.canada)).toEqual(["DeleteSecurityGroup", "DeleteKeyPair"]);
    expect(world.dns.records.size).toBe(0);
    expect(await world.level()).toBe("local world");
  });
});

describe("stop", () => {
  const state = (world: Awaited<ReturnType<typeof deployedWorld>>) => world.regions.canada.instances.get(world.id)!.state;

  test("saves the world, then stops and deletes nothing", async () => {
    const world = await deployedWorld();
    await stop(world.ctx, "survival");
    expect(await world.level()).toBe("cloud world");
    expect(state(world)).toBe("stopped");
    expect(deletions(world.regions.canada)).toEqual([]);
    expect(world.remote.commands).toContain("sudo /opt/mc/ctl stop");
  });

  test.each([...BREAKAGES, UNCLEAN_STOP])("still stops when %s", async (_, breakIt) => {
    const world = await deployedWorld();
    breakIt(world.remote);
    const error = await stop(world.ctx, "survival").catch((error: Error) => error);
    expect(String(error)).toContain("was not copied to this Mac");
    expect(state(world)).toBe("stopped");
    expect(await world.level()).toBe("local world");
    expect(deletions(world.regions.canada)).toEqual([]);
  });

  test("still stops when interrupted during the copy", async () => {
    const world = await deployedWorld();
    world.remote.download = async () => {
      world.interrupt.abort(new Error("interrupted"));
      world.ctx.signal.throwIfAborted();
    };
    await expect(stop(world.ctx, "survival")).rejects.toThrow("interrupted");
    expect(state(world)).toBe("stopped");
  });

  test("does nothing to a stopped server", async () => {
    const world = await deployedWorld("stopped");
    await stop(world.ctx, "survival");
    expect(world.regions.canada.names()).not.toContain("StartInstances");
    expect(world.regions.canada.names()).not.toContain("StopInstances");
  });

  test("fails when AWS refuses to stop the server", async () => {
    const world = await deployedWorld();
    world.regions.canada.failOn.set("StopInstances", new Error("no permission"));
    await expect(stop(world.ctx, "survival")).rejects.toThrow("no permission");
  });
});

describe("verification", () => {
  const hash = (digit: string) => digit.repeat(64);
  const good = new Map([
    ["mc.json", hash("a")],
    ["server.properties", hash("b")],
    ["world/level.dat", hash("c")],
  ]);

  test("accepts an identical tree", () => {
    expect(() => verifyCopy(good, new Map(good))).not.toThrow();
  });

  test("rejects missing, changed and extra files", () => {
    const changed = (path: string, value?: string) => {
      const copy = new Map(good);
      if (value) copy.set(path, value);
      else copy.delete(path);
      return copy;
    };
    for (const actual of [changed("world/level.dat"), changed("mc.json", hash("d")), changed("extra", hash("e"))]) {
      expect(() => verifyCopy(good, actual)).toThrow("verification failed for 1 of 3 files");
    }
  });

  test("parses file names with spaces and newlines", () => {
    const text = `${hash("a")}  ./world/a b\0${hash("b")}  ./odd\nname\0`;
    expect([...parseManifest(text).keys()]).toEqual(["world/a b", "odd\nname"]);
    expect(() => parseManifest("sha256sum: error")).toThrow("malformed");
  });

  test("refuses to swap under a running local server", async () => {
    const world = await deployedWorld();
    const lock = join(world.directory, "world/session.lock");
    await mkdir(join(world.directory, "world"), { recursive: true });
    await Bun.write(lock, "x");
    const holder = Bun.spawn(["/usr/bin/tail", "-f", lock], { stdout: "ignore" });
    await Bun.sleep(200);
    try {
      const error = await pull(world.ctx, "survival").catch((error: Error) => error);
      expect(String(error)).toContain("open in a running Minecraft server on this Mac");
      expect(await world.level()).toBe("local world");
    } finally {
      holder.kill();
    }
  });
});
