import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

const FILE = join(homedir(), ".config/mc/config.json");
const EXAMPLE = '{ "domain": "mc.example.com", "home": "~/.mc" }';
const SUBDOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z0-9-]{2,63}$/;

export type Settings = { domain: string; home: string };

export function parseSettings(value: unknown): Settings {
  const { domain, home = "~/.mc" } = (value ?? {}) as Record<keyof Settings, unknown>;
  if (typeof domain !== "string" || !SUBDOMAIN.test(domain)) {
    throw new Error(`${FILE} needs a "domain" that is a lowercase subdomain, such as mc.example.com`);
  }
  const path = typeof home === "string" ? home.replace(/^~(?=\/|$)/, homedir()) : "";
  if (!isAbsolute(path)) throw new Error(`${FILE} needs a "home" that is a full path or starts with ~/`);
  return { domain, home: normalize(path) };
}

export async function loadSettings(path = FILE): Promise<Settings> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`no settings yet: create ${path} with\n  ${EXAMPLE}`);
  return parseSettings(
    await file.json().catch(() => {
      throw new Error(`${path} is not valid JSON`);
    }),
  );
}
