import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { move } from "../src/commands/move.ts";
import { loadConfig } from "../src/config.ts";
import { createWorld, deletions, HOST_KEY } from "./fakes.ts";

const RECORD = "survival.mc.example.com";

async function deployedWorld(state = "running") {
  const world = await createWorld();
  await world.addLocal();
  await world.addState();
  const id = world.regions.canada.addServer("survival", state);
  world.dns.records.set(RECORD, "3.3.3.3");
  const oldState = () => world.regions.canada.instances.get(id)!.state;
  const living = () => [...world.regions.india.instances.values()].filter((server) => server.state !== "terminated");
  const key = () => Bun.file(join(world.home, "state/survival/id_ed25519")).text();
  return { ...world, id, oldState, living, key };
}

type World = Awaited<ReturnType<typeof deployedWorld>>;

const failing = (command: string) => (world: World) => {
  const run = world.remote.run.bind(world.remote);
  let failed = false;
  world.remote.run = async (text) => {
    if (!failed && text.includes(command)) {
      failed = true;
      throw new Error(`${command} broke`);
    }
    return run(text);
  };
};

const FAILURES: [string, (world: World) => void][] = [
  ["the new server cannot be created", (world) => void world.regions.india.failOn.set("RunInstances", new Error("no capacity"))],
  ["Java does not install", failing("cloud-init")],
  ["Minecraft does not stop cleanly", failing("ctl stop")],
  ["the snapshot fails", failing("ctl snapshot")],
  ["the copy arrives damaged", (world) => void (world.remote.corrupt = true)],
  ["the upload fails", (world) => void (world.remote.failOn = "upload")],
  ["Minecraft does not start in the new region", failing("ctl start")],
  ["the new server cannot be reached", (world) => void (world.ctx.ping = async () => Promise.reject(new Error("no reply")))],
  [
    "the address cannot be changed",
    (world) => {
      const set = world.dns.set;
      world.dns.set = async (record, ip) => {
        world.dns.set = set;
        await set(record, ip);
        throw new Error("dns broke");
      };
    },
  ],
  [
    "it is interrupted during the copy",
    (world) => {
      world.remote.download = async () => {
        world.interrupt.abort(new Error("interrupted"));
        world.ctx.signal.throwIfAborted();
      };
    },
  ],
];

describe("move", () => {
  test("moves the world, the address and the key, then deletes the old server", async () => {
    const world = await deployedWorld();
    await move(world.ctx, "survival", "india");
    expect(world.oldState()).toBe("terminated");
    expect(world.regions.canada.groups.size + world.regions.canada.keys.size).toBe(0);
    expect(world.living()).toHaveLength(1);
    expect(world.regions.india.groups.size).toBe(1);
    expect(world.dns.records.get(RECORD)).toBe(world.living()[0]!.ip!);
    expect(await world.level()).toBe("cloud world");
    expect((await loadConfig(world.home, "survival")).region).toBe("india");
    expect(await world.key()).toContain("OPENSSH PRIVATE KEY");
    expect(await Bun.file(join(world.home, "state/survival/known_hosts")).text()).toBe(`mc-survival ${HOST_KEY}\n`);
  });

  test("deletes nothing until the new server is reachable and has the address", async () => {
    const world = await deployedWorld();
    let before: unknown;
    world.ctx.ping = async (ip) => {
      before = { deleted: deletions(world.regions.canada), addressed: world.dns.records.get(RECORD) === ip };
      return { online: 0, max: 20 };
    };
    await move(world.ctx, "survival", "india");
    expect(before).toEqual({ deleted: [], addressed: true });
  });

  test("copies once while people play, then again after stopping", async () => {
    const world = await deployedWorld();
    await move(world.ctx, "survival", "india");
    const steps = world.remote.commands.filter((command) => /snapshot|stop|start/.test(command)).map((command) => command.split(" ").at(-1)!);
    expect(steps).toEqual(["snapshot", "stop", "snapshot", "start"]);
    expect(world.remote.uploads).toHaveLength(2);
  });

  test("leaves a working SSH config behind", async () => {
    const world = await deployedWorld();
    await move(world.ctx, "survival", "india");
    expect(world.connections.at(-1)).toBe(join(world.home, "state/survival"));
  });

  test.each(FAILURES)("goes back when %s", async (_, breakIt) => {
    const world = await deployedWorld();
    breakIt(world);
    const error = await move(world.ctx, "survival", "india").catch((error: Error) => error);
    expect(String(error)).toContain("survival is still in canada");
    expect(world.oldState()).toBe("running");
    expect(deletions(world.regions.canada)).toEqual([]);
    expect(world.living()).toEqual([]);
    expect(world.regions.india.groups.size + world.regions.india.keys.size).toBe(0);
    expect(world.dns.records.get(RECORD)).toBe("3.3.3.3");
    expect((await loadConfig(world.home, "survival")).region).toBe("canada");
    expect(await world.key()).toBe("key");
    expect(world.remote.commands.at(-1)).toBe("sudo /opt/mc/ctl start");
  });

  test("moves a stopped server, and stops it again on failure", async () => {
    const moved = await deployedWorld("stopped");
    await move(moved.ctx, "survival", "india");
    expect(moved.oldState()).toBe("terminated");

    const failed = await deployedWorld("stopped");
    failed.remote.failOn = "upload";
    await expect(move(failed.ctx, "survival", "india")).rejects.toThrow("still in canada");
    expect(failed.oldState()).toBe("stopped");
  });

  test("says so when the old server cannot be deleted", async () => {
    const world = await deployedWorld();
    world.regions.canada.failOn.set("TerminateInstances", new Error("no permission"));
    await expect(move(world.ctx, "survival", "india")).rejects.toThrow("may still cost money");
    expect(world.living()).toHaveLength(1);
  });

  test("refuses the same region, an unknown region and a missing server", async () => {
    const world = await deployedWorld();
    await expect(move(world.ctx, "survival", "canada")).rejects.toThrow("already in canada");
    await expect(move(world.ctx, "survival", "mars")).rejects.toThrow("unknown region");
    await expect(move(world.ctx, "creative", "india")).rejects.toThrow("no deployed server named creative");
    expect(world.regions.india.names()).not.toContain("RunInstances");
  });
});
