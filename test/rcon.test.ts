import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { scratch } from "./scratch.ts";

const RCON = join(import.meta.dir, "../src/server/rcon.py");
const PASSWORD = "secret";
const PACKET_BYTES = 4096;

let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function createMinecraft(answer: (command: string) => string) {
  const commands: string[] = [];
  const packet = (id: number, body: Uint8Array) => {
    const header = Buffer.alloc(12);
    header.writeInt32LE(body.length + 10, 0);
    header.writeInt32LE(id, 4);
    return Buffer.concat([header, body, Buffer.alloc(2)]);
  };
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        if (data.readInt32LE(0) !== data.length - 4) return void socket.end();
        const [id, kind] = [data.readInt32LE(4), data.readInt32LE(8)];
        const text = data.toString("utf8", 12, data.length - 2);
        if (kind === 3) return void socket.write(packet(text === PASSWORD ? id : -1, Buffer.alloc(0)));
        if (kind === 2) commands.push(text);
        const reply = Buffer.from(kind === 2 ? answer(text) : `Unknown request ${kind.toString(16)}`);
        for (let start = 0; start === 0 || start < reply.length; start += PACKET_BYTES) {
          socket.write(packet(id, reply.subarray(start, start + PACKET_BYTES)));
        }
      },
    },
  });
  stop = () => listener.stop(true);

  const server = await scratch("rcon-");
  const configure = (password: string, port = listener.port) =>
    Bun.write(join(server, "server.properties"), `# comment\nmotd=a=b\nrcon.port=${port}\nrcon.password=${password}\n`);
  await configure(PASSWORD);
  const run = async (args: string[], input = "") => {
    const child = Bun.spawn(["uv", "run", "--no-project", "--python", "3.9", "python", "-I", RCON, ...args], {
      env: { ...process.env, MC_SERVER: server },
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  return { commands, configure, run };
}

describe("rcon.py", () => {
  test("joins its arguments into one command", async () => {
    const { run, commands } = await createMinecraft(() => "Set the time");
    expect(await run(["time", "set", "day"])).toEqual({ stdout: "Set the time\n", stderr: "", code: 0 });
    expect(commands).toEqual(["time set day"]);
  });

  test.each([
    ["shorter than one packet", "short"],
    ["empty", ""],
    ["exactly one packet long", "x".repeat(PACKET_BYTES)],
    ["split in the middle of a character", `x${"é".repeat(PACKET_BYTES)}end`],
  ])("reads a reply that is %s", async (_, reply) => {
    const { run } = await createMinecraft(() => reply);
    expect(await run(["help"])).toEqual({ stdout: `${reply}\n`, stderr: "", code: 0 });
  });

  test("fails when Minecraft refuses the password or is not there", async () => {
    const { run, configure } = await createMinecraft(() => "");
    await configure("wrong");
    expect(await run(["list"])).toMatchObject({ code: 1, stderr: expect.stringContaining("password rejected") });
    await configure(PASSWORD, 1);
    expect(await run(["list"])).toMatchObject({ code: 1, stderr: expect.stringContaining("Minecraft did not answer") });
  });

  test("runs one command per line with no arguments", async () => {
    const { run, commands } = await createMinecraft((command) => `ran ${command}`);
    expect(await run([], "list\nsay it's $(here)\n")).toEqual({ stdout: "ran list\nran say it's $(here)\n", stderr: "", code: 0 });
    expect(commands).toEqual(["list", "say it's $(here)"]);
  });

  test("keeps reading lines while Minecraft is down", async () => {
    const { run, configure } = await createMinecraft(() => "");
    await configure(PASSWORD, 1);
    const { stdout, code } = await run([], "list\nlist\n");
    expect(stdout.match(/Minecraft did not answer/g)).toHaveLength(2);
    expect(code).toBe(0);
  });
});
