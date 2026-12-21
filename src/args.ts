import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

const options = {
  region: { type: "string" },
  size: { type: "string" },
  heap: { type: "string" },
  version: { type: "string" },
  allow: { type: "string", multiple: true, default: [] },
  "accept-eula": { type: "boolean", default: false },
  lines: { type: "string" },
  profile: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} satisfies ParseArgsOptionsConfig;

export function parse(args: string[]) {
  const { tokens } = parseArgs({ args, options, allowPositionals: true, strict: false, tokens: true });
  const [command, name] = tokens.filter((token) => token.kind === "positional");
  const end = command?.value === "shell" && name ? name.index + 1 : args.length;
  const { values, positionals } = parseArgs({ args: args.slice(0, end), options, allowPositionals: true });
  return { values, positionals, consoleCommand: args.slice(end) };
}
