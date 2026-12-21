const REQUIRED = {
  "enforce-secure-profile": "false",
  "online-mode": "true",
  "white-list": "true",
  "enforce-whitelist": "true",
  "enable-status": "true",
  "enable-query": "false",
  "enable-rcon": "true",
  "broadcast-rcon-to-ops": "false",
  "rcon.ip": "127.0.0.1",
  "rcon.port": "25575",
  "server-ip": "",
  "server-port": "25565",
};

const password = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");

export function readProperties(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim()]),
  );
}

export function enforceProperties(text: string): string {
  const current = readProperties(text);
  const strong = /^[0-9a-f]{48}$/.test(current["rcon.password"] ?? "");
  const wanted: Record<string, string> = {
    ...REQUIRED,
    "rcon.password": strong ? current["rcon.password"]! : password(),
  };
  const kept = text
    .split(/\r?\n/)
    .filter((line) => line !== "" && !Object.hasOwn(wanted, line.slice(0, line.indexOf("=")).trim()));
  return [...kept, ...Object.entries(wanted).map(([key, value]) => `${key}=${value}`), ""].join("\n");
}
