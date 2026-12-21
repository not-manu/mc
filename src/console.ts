import { stripVTControlCharacters } from "node:util";

const MAX_COMMAND_BYTES = 1446;
const TAKES_IT_DOWN = /^[\s/]*([\w.-]+:)?(stop|restart)(?!\S)/i;
const NOT_RCON_NOISE = String.raw`^(?!\[[\d:]+ INFO\]: Thread RCON Client )`;
const JOURNAL = `sudo journalctl -u minecraft -o cat -q --no-pager -g '${NOT_RCON_NOISE}'`;

export const RCON = "sudo /opt/mc/rcon";

export const recentLog = (lines: number, until = "now"): string =>
  `set -o pipefail; ${JOURNAL} -n ${lines} --until "${until}" | tac`;

export const followLog = (lines: number): string =>
  `start=@$(date +%s.%6N); ${recentLog(lines, "$start")}; exec ${JOURNAL} -f --no-tail --since "$start"`;

export const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export const clean = (text: string): string =>
  stripVTControlCharacters(text)
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .replace(/§[0-9a-z]/gi, "")
    .trimEnd();

export function parseCommand(name: string, text: string): string {
  if (TAKES_IT_DOWN.test(text)) {
    throw new Error(`that would leave Minecraft down while AWS keeps billing for the server: use mc stop ${name}`);
  }
  const command = text.trim().replace(/^\//, "");
  if (!command) throw new Error("the command is empty");
  const bytes = Buffer.byteLength(command);
  if (bytes > MAX_COMMAND_BYTES) {
    throw new Error(`the command is ${bytes} bytes long, and Minecraft accepts at most ${MAX_COMMAND_BYTES} from here`);
  }
  return command;
}
