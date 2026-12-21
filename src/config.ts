import { join } from "node:path";
import { assertName } from "./names.ts";

export const REGIONS = {
  canada: "ca-central-1",
  ireland: "eu-west-1",
  frankfurt: "eu-central-1",
  india: "ap-south-1",
} as const;

export type Region = keyof typeof REGIONS;
export const ALL_REGIONS = Object.keys(REGIONS) as Region[];

export const SIZES = {
  normal: { type: "m8g.large", memory: 8, heap: 5 },
  heavy: { type: "r8g.large", memory: 16, heap: 12 },
  event: { type: "m8g.xlarge", memory: 16, heap: 12 },
  big: { type: "m8g.2xlarge", memory: 32, heap: 24 },
} as const;

export type Size = keyof typeof SIZES;

export const DEFAULTS = { region: "canada", size: "normal", version: "26.3" } as const;

const SYSTEM_MEMORY = 2;

export type ServerConfig = {
  name: string;
  region: Region;
  size: Size;
  heap: number;
  version: string;
  build: number;
  java: number;
  jar: string;
};

const pick = <T extends object>(options: T, value: unknown, label: string): keyof T => {
  if (typeof value === "string" && Object.hasOwn(options, value)) return value as keyof T;
  throw new Error(`unknown ${label} ${JSON.stringify(value)}: use ${Object.keys(options).join(", ")}`);
};

export const parseRegion = (value: unknown): Region => pick(REGIONS, value, "region");
export const parseSize = (value: unknown): Size => pick(SIZES, value, "size");

export function parseHeap(value: unknown, size: Size): number {
  const heap = Number(value);
  const limit = SIZES[size].memory - SYSTEM_MEMORY;
  if (!Number.isInteger(heap) || heap < 1 || heap > limit) {
    throw new Error(`heap must be a whole number of GB from 1 to ${limit} for size ${size}`);
  }
  return heap;
}

export function parseConfig(value: unknown): ServerConfig {
  const raw = value as Record<keyof ServerConfig, unknown>;
  const size = parseSize(raw.size);
  if (!Number.isInteger(raw.java) || !Number.isInteger(raw.build)) {
    throw new Error("mc.json needs whole numbers for java and build");
  }
  if (typeof raw.jar !== "string" || !/^[\w.-]+\.jar$/.test(raw.jar)) {
    throw new Error("mc.json needs a plain .jar file name");
  }
  return {
    name: assertName(String(raw.name)),
    region: parseRegion(raw.region),
    size,
    heap: parseHeap(raw.heap, size),
    version: String(raw.version),
    build: raw.build as number,
    java: raw.java as number,
    jar: raw.jar,
  };
}

export function pathsFor(home: string) {
  const servers = join(home, "servers");
  const state = join(home, "state");
  return {
    server: (name: string) => join(servers, assertName(name)),
    config: (name: string) => join(servers, assertName(name), "mc.json"),
    properties: (name: string) => join(servers, assertName(name), "server.properties"),
    incoming: (name: string, stamp: string) => join(servers, ".incoming", assertName(name), stamp),
    old: (name: string) => join(servers, ".old", assertName(name)),
    state: (name: string) => join(state, assertName(name)),
    nextState: (name: string) => join(state, ".next", assertName(name)),
    retiredState: (name: string, stamp: string) => join(state, ".old", `${assertName(name)}-${stamp}`),
    servers,
  };
}

export async function loadConfig(home: string, name: string): Promise<ServerConfig> {
  const file = Bun.file(pathsFor(home).config(name));
  if (!(await file.exists())) throw new Error(`no local server named ${name}: run mc new ${name}`);
  const config = parseConfig(await file.json());
  if (config.name !== name) throw new Error(`${file.name} is for ${config.name}, not ${name}`);
  return config;
}

export async function saveConfig(path: string, config: ServerConfig): Promise<void> {
  await Bun.write(path, `${JSON.stringify(config, null, 2)}\n`);
}

export const timestamp = (): string => new Date().toISOString().replace(/[:.]/g, "-");
