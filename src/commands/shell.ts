import { clearScreenDown, createInterface, cursorTo, type Interface, moveCursor } from "node:readline";
import { clean, followLog, parseCommand, quote, RCON } from "../console.ts";
import type { Context } from "../context.ts";
import { messageOf } from "../errors.ts";
import type { Remote } from "../remote.ts";
import { openRunning } from "../session.ts";

type Terminal = Pick<NodeJS.Process, "stdin" | "stdout">;

export async function shell(ctx: Context, name: string, words: string[], terminal: Terminal = process): Promise<void> {
  if (words.length) {
    const command = parseCommand(name, words.join(" "));
    const remote = await openRunning(ctx, name);
    const reply = clean(await remote.run(`${RCON} ${quote(command)}`));
    if (reply) ctx.log(reply);
    return;
  }
  if (!terminal.stdin.isTTY || !terminal.stdout.isTTY) {
    throw new Error(
      `mc shell ${name} needs a terminal. Without one, use mc shell ${name} <command> to run a command and mc logs ${name} to read the log`,
    );
  }
  await interact(ctx, name, await openRunning(ctx, name), terminal);
}

async function interact(ctx: Context, name: string, remote: Remote, { stdin, stdout }: Terminal): Promise<void> {
  ctx.log(`This is the Minecraft console of ${name}. Ctrl-C, Ctrl-D or exit leaves it, and the server keeps running.`);
  const log = remote.open(followLog(50));
  const rcon = remote.open(RCON);
  const prompt: Interface & { prevRows?: number } = createInterface({ input: stdin, output: stdout, prompt: "> " });
  const left = Promise.withResolvers<true>();
  let open = true;

  const erasePrompt = (): void => {
    moveCursor(stdout, 0, -prompt.getCursorPos().rows);
    cursorTo(stdout, 0);
    clearScreenDown(stdout);
    prompt.prevRows = 0;
  };
  const print = (text: string): void => {
    if (open) erasePrompt();
    stdout.write(`${text}\n`);
    if (open) prompt.prompt(true);
  };
  const printAll = async (output: ReadableStream<Uint8Array>): Promise<false> => {
    const decoder = new TextDecoder();
    let partial = "";
    for await (const chunk of output) {
      const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
      partial = lines.pop()!;
      const text = clean(lines.join("\n"));
      if (text) print(text);
    }
    return false;
  };

  prompt.on("line", (line) => {
    if (line.trim() === "exit") return prompt.close();
    try {
      if (line.trim()) {
        rcon.stdin.write(`${parseCommand(name, line)}\n`);
        rcon.stdin.flush();
      }
      prompt.prompt();
    } catch (error) {
      print(`error: ${messageOf(error)}`);
    }
  });
  prompt.on("close", () => {
    erasePrompt();
    open = false;
    left.resolve(true);
  });

  try {
    prompt.prompt();
    const replies = printAll(rcon.stdout);
    const leaving = await Promise.race([left.promise, replies, printAll(log.stdout)]);
    ctx.signal.throwIfAborted();
    if (!leaving) {
      throw new Error(`${name} closed the connection. It may have stopped itself, so check mc ls and start it again with mc deploy ${name}`);
    }
    rcon.stdin.end();
    await Promise.race([replies, Bun.sleep(3000)]);
  } finally {
    prompt.close();
    log.kill();
    rcon.kill();
    await Promise.all([log.exited, rcon.exited]);
  }
  ctx.log(`Left ${name}. It is still running.`);
}
