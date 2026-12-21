import { describe, expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { scratch } from "./scratch.ts";

const CTL = join(import.meta.dir, "../src/server/ctl.sh");

async function createBox(options: { players?: number | "down"; uptime?: number; active?: number; stopResult?: string; copy?: string } = {}) {
  const box = await scratch("ctl-");
  const script = async (path: string, body: string) => {
    await Bun.write(join(box, path), `#!/bin/bash\n${body}\n`);
    await chmod(join(box, path), 0o755);
  };
  const players = options.players ?? 0;
  await script(
    "tools/rcon",
    `echo "rcon $*" >> ${box}/log
${players === "down" ? "exit 1" : ""}
case "$*" in
  minecraft:list) echo "There are ${players} of a max of 20 players online: " ;;
  minecraft:save-off) echo "Automatic saving is now disabled" ;;
  "minecraft:save-all flush") echo "Saving the game (this may take a moment!)Saved the game" ;;
esac`,
  );
  await script("bin/systemctl", `echo "systemctl $*" >> ${box}/log\n[[ $1 == show ]] && echo ${options.stopResult ?? "success"}\nexit 0`);
  await script("bin/cp", `echo cp >> ${box}/log\n${options.copy ?? 'exec /bin/cp "$1" "$3" "$4"'}`);
  await script("bin/pgrep", "exit 1");
  await mkdir(join(box, "server"));
  await Bun.write(join(box, "server/level.dat"), "world");
  await Bun.write(join(box, "uptime"), `${options.uptime ?? 5000}.42 1.0\n`);
  if (options.active !== undefined) await Bun.write(join(box, "active"), `${options.active}\n`);

  const run = async (command: string) => {
    const child = Bun.spawn(["/bin/bash", CTL, command], {
      env: {
        PATH: `${box}/bin:/usr/bin:/bin:/sbin`,
        MC_TOOLS: `${box}/tools`,
        MC_SERVER: `${box}/server`,
        MC_SNAPSHOT: `${box}/snapshot`,
        MC_ACTIVE: `${box}/active`,
        MC_UPTIME: `${box}/uptime`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await child.exited;
    const log = (await Bun.file(join(box, "log")).text().catch(() => "")).trim().split("\n");
    return { code, log, stdout: await new Response(child.stdout).text() };
  };
  return { box, run, active: async () => Number(await Bun.file(join(box, "active")).text()) };
}

describe("snapshot", () => {
  const saves = (log: string[]) => log.filter((line) => /save|cp/.test(line));

  test("saves, copies, then turns saving back on", async () => {
    const { run, box } = await createBox();
    const { code, log } = await run("snapshot");
    expect(code).toBe(0);
    expect(saves(log)).toEqual(["rcon minecraft:save-off", "rcon minecraft:save-all flush", "cp", "rcon minecraft:save-on"]);
    expect(await Bun.file(join(box, "snapshot/level.dat")).text()).toBe("world");
  });

  test("turns saving back on when the copy fails", async () => {
    const { run } = await createBox({ copy: "exit 1" });
    const { code, log } = await run("snapshot");
    expect(code).not.toBe(0);
    expect(log.at(-1)).toBe("rcon minecraft:save-on");
  });

  test("turns saving back on when it is killed mid-copy", async () => {
    const { run } = await createBox({ copy: "kill -TERM $PPID" });
    const { code, log } = await run("snapshot");
    expect(code).not.toBe(0);
    expect(log.at(-1)).toBe("rcon minecraft:save-on");
  });
});

describe("stop", () => {
  test("fails when Minecraft had to be killed", async () => {
    expect((await (await createBox()).run("stop")).code).toBe(0);
    expect((await (await createBox({ stopResult: "timeout" })).run("stop")).code).not.toBe(0);
  });
});

describe("idle shutdown", () => {
  const poweredOff = (log: string[]) => log.includes("systemctl poweroff");

  test.each([
    ["stops after 15 minutes with no players", { uptime: 5000, active: 4100 }, true],
    ["waits until the 15 minutes are up", { uptime: 5000, active: 4101 }, false],
    ["stays up while someone is playing", { uptime: 5000, active: 1, players: 3 }, false],
    ["gives 20 minutes after boot", { uptime: 1199, active: 30 }, false],
    ["stops after the boot grace period", { uptime: 1200, active: 30 }, true],
    ["stops when Minecraft is down", { uptime: 5000, active: 4000, players: "down" as const }, true],
    ["starts counting on the first check", { uptime: 5000 }, false],
  ])("%s", async (_, options, expected) => {
    const { run } = await createBox(options);
    const { code, log } = await run("idle");
    expect(code).toBe(0);
    expect(poweredOff(log)).toBe(expected);
  });

  test("a player resets the countdown, and so does a pull", async () => {
    const playing = await createBox({ uptime: 5000, active: 1, players: 1 });
    await playing.run("idle");
    expect(await playing.active()).toBe(5000);
    const pulling = await createBox({ uptime: 5000, active: 1 });
    await pulling.run("snapshot");
    expect(await pulling.active()).toBe(5000);
  });
});
