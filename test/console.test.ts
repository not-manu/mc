import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parse } from "../src/args.ts";
import { logs } from "../src/commands/logs.ts";
import { shell } from "../src/commands/shell.ts";
import { clean, followLog, parseCommand, quote, recentLog } from "../src/console.ts";
import { createWorld } from "./fakes.ts";
import { scratch } from "./scratch.ts";

async function deployedWorld(state = "running") {
  const world = await createWorld();
  await world.addState();
  world.regions.canada.addServer("survival", state);
  return world;
}

describe("arguments", () => {
  test("sends everything after the server name to Minecraft", () => {
    const { values, positionals, consoleCommand } = parse(["--profile", "me", "shell", "survival", "tp", "player1", "-10", "64", "--profile", "-h", "--"]);
    expect(values).toMatchObject({ profile: "me", help: false });
    expect(positionals).toEqual(["shell", "survival"]);
    expect(consoleCommand).toEqual(["tp", "player1", "-10", "64", "--profile", "-h", "--"]);
    expect(parse(["shell", "--profile=me", "survival"])).toMatchObject({ values: { profile: "me" }, consoleCommand: [] });
  });

  test("stays strict for every other command", () => {
    expect(parse(["logs", "survival", "--lines", "5"])).toMatchObject({ values: { lines: "5" }, consoleCommand: [] });
    expect(parse(["logs", "survival", "extra"]).positionals).toEqual(["logs", "survival", "extra"]);
    expect(() => parse(["pull", "survival", "--nope"])).toThrow("--nope");
    expect(() => parse(["shell", "--nope", "survival"])).toThrow("--nope");
  });
});

describe("commands", () => {
  test.each(["stop", "/stop", "//stop", " / stop", "STOP", "restart", "stop now", "minecraft:stop", "/bukkit:stop", "spigot:restart"])(
    "refuses %p",
    (command) => expect(() => parseCommand("survival", command)).toThrow("mc stop survival"),
  );

  test.each([
    ["/list", "list"],
    ["//wand", "/wand"],
    ["  say stop ", "say stop"],
    ["stopsound @a", "stopsound @a"],
    ["stopwatch query a", "stopwatch query a"],
  ])("turns %p into %p", (typed, sent) => expect(parseCommand("survival", typed)).toBe(sent));

  test("refuses a command that is empty or too long", () => {
    expect(() => parseCommand("survival", " / ")).toThrow("empty");
    expect(parseCommand("survival", "x".repeat(1446))).toHaveLength(1446);
    expect(() => parseCommand("survival", "é".repeat(724))).toThrow("1448 bytes");
  });

  test("quoting stops a remote shell from running anything", async () => {
    const box = await scratch("quote-");
    const attacks = ["; touch pwned", "$(touch pwned)", "`touch pwned`", "'; touch pwned; '", "\ntouch pwned\n", "\\'; touch pwned #", "&& touch pwned", "| touch pwned", "> pwned", '" ; touch pwned; "', "$HOME *"];
    for (const attack of attacks) {
      for (const sh of ["/bin/bash", "/bin/sh"]) {
        const child = Bun.spawn([sh, "-c", `printf %s ${quote(attack)}`], { cwd: box });
        expect(await new Response(child.stdout).text()).toBe(attack);
      }
    }
    expect(await readdir(box)).toEqual([]);
  });
});

describe("output", () => {
  test.each([
    ["colours", "\x1b[31mred\x1b[0m", "red"],
    ["window titles", "\x1b]0;owned\x07hi", "hi"],
    ["screen clearing", "a\x1b[2J\x1b[Hb", "ab"],
    ["8-bit escapes", "a\x9b2Jb", "ab"],
    ["carriage returns, bells and backspaces", "a\r\x07\x08b", "ab"],
    ["Minecraft colour codes", "§aThere §x§1§2are§r 2", "There are 2"],
  ])("removes %s", (_, dirty, expected) => expect(clean(dirty)).toBe(expected));

  test("keeps tabs, line breaks and other languages", () => {
    expect(clean("\tat x\n\nüñ 日本 🎉\n\n")).toBe("\tat x\n\nüñ 日本 🎉");
  });

  test("the log filter only hides the server's own RCON lines", () => {
    const pattern = new RegExp(recentLog(5).match(/-g '(.+?)'/)![1]!);
    expect(pattern.test("[12:00:00 INFO]: Thread RCON Client /127.0.0.1 started")).toBe(false);
    expect(pattern.test("[12:00:00 INFO]: Thread RCON Client /127.0.0.1 shutting down")).toBe(false);
    expect(pattern.test("[12:00:00 INFO]: <player1> Thread RCON Client /127.0.0.1 started")).toBe(true);
    expect(pattern.test("[12:00:00 INFO]: player1 joined the game")).toBe(true);
  });
});

describe("one-shot forms", () => {
  test("run a command and print the reply", async () => {
    const world = await deployedWorld();
    world.remote.replies["/opt/mc/rcon"] = "§6There are 0 players\n\n";
    await shell(world.ctx, "survival", ["/tp", "player1", "-10", "it's; $(x)"]);
    expect(world.remote.commands.at(-1)).toBe(`sudo /opt/mc/rcon 'tp player1 -10 it'\\''s; $(x)'`);
    expect(world.logs).toEqual(["There are 0 players"]);
  });

  test("print the log", async () => {
    const world = await deployedWorld();
    world.remote.replies.journalctl = "one\n\x1b[2Jtwo\n";
    await logs(world.ctx, "survival");
    await logs(world.ctx, "survival", "7");
    expect(world.logs).toEqual(["one\ntwo", "one\ntwo"]);
    expect(world.remote.commands.filter((command) => command.includes("journalctl"))).toEqual([recentLog(100), recentLog(7)]);
  });

  test.each(["0", "-1", "1.5", "ten", "", "1e30"])("reject --lines %p", async (lines) => {
    const world = await deployedWorld();
    await expect(logs(world.ctx, "survival", lines)).rejects.toThrow("positive whole number");
    expect(world.regions.canada.calls).toEqual([]);
  });

  test("refuse stop and a missing terminal before contacting AWS", async () => {
    const world = await deployedWorld();
    await expect(shell(world.ctx, "survival", ["/minecraft:stop"])).rejects.toThrow("mc stop survival");
    const pipes = { stdin: new PassThrough(), stdout: new PassThrough() } as unknown as NodeJS.Process;
    await expect(shell(world.ctx, "survival", [], pipes)).rejects.toThrow(/mc shell survival <command>.*mc logs survival/);
    expect(world.regions.canada.calls).toEqual([]);
  });

  test("move the SSH rule to this IP and never touch the idle timer", async () => {
    const world = await deployedWorld();
    await logs(world.ctx, "survival");
    await shell(world.ctx, "survival", ["list"]);
    const rules = world.regions.canada.groups.get("sg-survival")!.permissions;
    expect(rules.map((rule) => rule.IpRanges[0].CidrIp)).toEqual(["8.8.4.4/32"]);
    expect(world.remote.commands.join("\n")).not.toContain("/opt/mc/ctl");
  });

  test.each(["stopped", "stopping", "pending", "shutting-down"])("never start a server that is %s", async (state) => {
    const world = await deployedWorld(state);
    await expect(logs(world.ctx, "survival")).rejects.toThrow(`survival is ${state}, not running: start it with mc deploy survival`);
    await expect(shell(world.ctx, "survival", ["list"])).rejects.toThrow("mc deploy survival");
    expect(new Set(world.regions.canada.names())).toEqual(new Set(["DescribeInstances"]));
    expect(world.remote.commands).toEqual([]);
  });

  test("suggest a deploy when there is no such server", async () => {
    const world = await createWorld();
    await expect(logs(world.ctx, "survival")).rejects.toThrow("no deployed server named survival: run mc deploy survival");
  });
});

describe("interactive shell", () => {
  async function openShell(change: (world: Awaited<ReturnType<typeof deployedWorld>>) => void = () => {}) {
    process.env.TERM = "xterm-256color";
    const world = await deployedWorld();
    change(world);
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    let screen = "";
    stdout.on("data", (chunk) => void (screen += chunk));
    const done = shell(world.ctx, "survival", [], { stdin, stdout } as unknown as NodeJS.Process).then(
      () => "left",
      (error: Error) => error.message,
    );
    const see = async (text: string) => {
      for (let tries = 0; !screen.includes(text); tries++) {
        if (tries > 200) throw new Error(`never saw ${JSON.stringify(text)} in ${JSON.stringify(screen)}`);
        await Bun.sleep(10);
      }
    };
    const type = (keys: string) => void stdin.write(keys);
    return { world, done, see, type, screen: () => screen };
  }

  const expectNoChildren = ({ remote }: Awaited<ReturnType<typeof deployedWorld>>) => {
    expect(remote.opened).toHaveLength(2);
    for (const child of remote.opened) expect(child.exitCode ?? child.signalCode).not.toBeNull();
  };

  test("shows the log, runs commands and recalls them", async () => {
    const { world, done, see, type, screen } = await openShell();
    await see("ready\n");
    type("/list\r");
    await see("ran list\n");
    type("\x1b[A\x1b[D\x1b[C!\r");
    await see("ran list!\n");
    type("stop\r");
    await see("use mc stop survival");
    type("exit\r");
    expect(await done).toBe("left");
    expect(screen()).not.toContain("ran stop");
    expect(world.logs[0]).toContain("the server keeps running");
    expect(world.logs.at(-1)).toBe("Left survival. It is still running.");
    expect(world.remote.commands.slice(-2)).toEqual([followLog(50), "sudo /opt/mc/rcon"]);
    expect(world.regions.canada.names()).not.toContain("StopInstances");
    expectNoChildren(world);
  });

  test("puts log lines above a half-typed command and keeps it", async () => {
    const { done, see, type, screen } = await openShell((world) => {
      world.remote.programs.log = "echo first; sleep 0.3; echo second; exec sleep 60";
    });
    await see("first\n");
    type("say hel");
    await see("second\n");
    await see("second\n\x1b[1G\x1b[0J> say hel");
    type("lo\r");
    await see("ran say hello\n");
    expect(screen().indexOf("second")).toBeLessThan(screen().indexOf("ran say hello"));
    type("\x04");
    expect(await done).toBe("left");
  });

  test("moves up past a pasted command that wraps, exactly once", async () => {
    const { done, see, type, screen } = await openShell((world) => {
      world.remote.programs.log = "echo first; sleep 0.3; echo second; sleep 0.2; echo third; exec sleep 60";
    });
    await see("first\n");
    const pasted = `say ${"x".repeat(200)}`;
    type(pasted);
    await see("third\n");
    await Bun.sleep(20);
    const redraw = (line: string) => `\x1b[2A\x1b[1G\x1b[0J${line}\n\x1b[1G\x1b[0J> ${pasted}`;
    expect(screen()).toContain(redraw("second"));
    expect(screen()).toContain(redraw("third"));
    type("\x03");
    expect(await done).toBe("left");
  });

  test("sends what was typed just before exit", async () => {
    const { done, type, screen, see } = await openShell((world) => {
      world.remote.programs.rcon = 'while read -r line; do sleep 0.2; echo "ran $line"; done';
    });
    await see("ready");
    type("say one\rsay two\rexit\r");
    expect(await done).toBe("left");
    expect(screen()).toContain("ran say two\n");
  });

  test.each([
    ["Ctrl-C", "\x03"],
    ["Ctrl-D", "\x04"],
  ])("leaves on %s", async (_, key) => {
    const { world, done, see, type } = await openShell();
    await see("ready");
    type(key);
    expect(await done).toBe("left");
    expectNoChildren(world);
  });

  test.each(["log", "rcon"] as const)("ends with an explanation when the %s connection drops", async (which) => {
    const { world, done } = await openShell((world) => {
      world.remote.programs[which] = "sleep 0.1";
    });
    expect(await done).toContain("survival closed the connection");
    expectNoChildren(world);
  });

  test("closes both connections when interrupted from outside", async () => {
    const { world, done, see } = await openShell();
    await see("ready");
    world.interrupt.abort(new Error("interrupted"));
    for (const child of world.remote.opened) child.kill();
    expect(await done).toBe("interrupted");
    expectNoChildren(world);
  });
});

test("mc shell without a terminal fails fast from the command line", async () => {
  const home = await scratch("cli-");
  await Bun.write(join(home, ".config/mc/config.json"), JSON.stringify({ domain: "mc.example.com", home }));
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
      env: { PATH: process.env.PATH, HOME: home },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: await child.exited, stderr: await new Response(child.stderr).text() };
  };
  expect(await run("shell", "survival")).toMatchObject({ code: 1, stderr: expect.stringContaining("needs a terminal") });
  expect(await run("shell", "survival", "stop")).toMatchObject({ code: 1, stderr: expect.stringContaining("mc stop survival") });
  expect(await run("logs", "survival", "extra")).toMatchObject({ code: 1, stderr: expect.stringContaining("unexpected argument extra") });
});
