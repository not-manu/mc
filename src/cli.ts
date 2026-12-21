#!/usr/bin/env bun
import { parse } from "./args.ts";
import { deploy } from "./commands/deploy.ts";
import { list } from "./commands/ls.ts";
import { logs } from "./commands/logs.ts";
import { move } from "./commands/move.ts";
import { createLocal } from "./commands/new.ts";
import { pull } from "./commands/pull.ts";
import { remove } from "./commands/rm.ts";
import { shell } from "./commands/shell.ts";
import { stop } from "./commands/stop.ts";
import { REGIONS, SIZES } from "./config.ts";
import { createContext } from "./context.ts";
import { messageOf } from "./errors.ts";
import { loadSettings } from "./settings.ts";

const USAGE = `mc: personal Minecraft servers on AWS

  mc new <name> --allow <player,...>    create a Paper server on this Mac
  mc deploy <name>                      put it on AWS, or start it again if it is stopped
  mc ls                                 show every server, live from AWS
  mc shell <name>                       open the Minecraft console: live log, and type commands
  mc shell <name> <command>             run one Minecraft command and print the reply
  mc logs <name>                        print the end of the log
  mc pull <name>                        copy the world back to this Mac
  mc move <name> <region>               move it to another region, keeping its address
  mc stop <name>                        copy the world back to this Mac, then turn the server off
  mc rm <name>                          pull, verify, then delete the server from AWS

Options
  --region   ${Object.keys(REGIONS).join(", ")}
  --size     ${Object.entries(SIZES).map(([name, size]) => `${name} (${size.type})`).join(", ")}
  --heap     Java heap in whole GB
  --version  Minecraft version for mc new
  --allow    players to whitelist for mc new
  --accept-eula  accept the Minecraft EULA without the prompt
  --lines    how many log lines mc logs prints, 100 if not given
  --profile  AWS profile to use

Options for mc shell go before the server name. Everything after it is sent to Minecraft.`;

function askEula(): boolean {
  if (!process.stdin.isTTY) return false;
  return confirm("Do you accept the Minecraft EULA (https://aka.ms/MinecraftEULA)?");
}

function cleanUpOnInterrupt(interrupt: AbortController): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (!interrupt.signal.aborted) console.error("\nInterrupted, cleaning up. Please wait.");
      interrupt.abort(new Error("interrupted"));
    });
  }
}

async function run(): Promise<void> {
  const { values, positionals, consoleCommand } = parse(process.argv.slice(2));
  const [command, name, ...others] = positionals;
  const [destination, ...rest] = command === "move" ? others : [undefined, ...others];
  if (values.help || !command) return console.log(USAGE);
  if (rest.length) throw new Error(`unexpected argument ${rest[0]}`);

  const interrupt = new AbortController();
  const ctx = createContext({ ...(await loadSettings()), profile: values.profile, signal: interrupt.signal });

  if (command === "ls") return list(ctx);
  if (!name) throw new Error(`mc ${command} needs a server name`);
  switch (command) {
    case "new": {
      const allow = values.allow.flatMap((players) => players.split(",")).filter(Boolean);
      return void (await createLocal(ctx, name, { ...values, allow, acceptEula: () => values["accept-eula"] || askEula() }));
    }
    case "deploy":
      cleanUpOnInterrupt(interrupt);
      return deploy(ctx, name, values);
    case "move":
      if (!destination) throw new Error(`mc move needs a region: ${Object.keys(REGIONS).join(", ")}`);
      cleanUpOnInterrupt(interrupt);
      return move(ctx, name, destination);
    case "shell":
      cleanUpOnInterrupt(interrupt);
      return shell(ctx, name, consoleCommand);
    case "logs":
      cleanUpOnInterrupt(interrupt);
      return logs(ctx, name, values.lines);
    case "pull":
      cleanUpOnInterrupt(interrupt);
      return pull(ctx, name);
    case "stop":
      cleanUpOnInterrupt(interrupt);
      return stop(ctx, name);
    case "rm":
      cleanUpOnInterrupt(interrupt);
      return remove(ctx, name);
    default:
      throw new Error(`unknown command ${command}: run mc --help`);
  }
}

try {
  await run();
  process.exit(0);
} catch (error) {
  console.error(`error: ${messageOf(error)}`);
  if (error instanceof Error && error.name === "CredentialsProviderError") {
    console.error("Sign in with aws login (AWS CLI 2.32 or newer), adding --profile here if you used one there.");
  }
  process.exit(1);
}
