import { dlopen, FFIType } from "bun:ffi";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { pathsFor, timestamp } from "./config.ts";
import { exec } from "./exec.ts";

const RENAME_SWAP = 2;
const KEEP_OLD = 3;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

export type Manifest = Map<string, string>;

export const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

export async function listLocal(home: string): Promise<string[]> {
  const entries = await readdir(pathsFor(home).servers, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
}

export async function assertNotRunningLocally(directory: string): Promise<void> {
  const locks = await Array.fromAsync(new Bun.Glob("**/session.lock").scan({ cwd: directory, absolute: true })).catch(
    () => [],
  );
  if (!locks.length) return;
  const holders = await exec(["/usr/sbin/lsof", "-t", "--", ...locks]).catch(() => "");
  if (holders.trim()) {
    throw new Error(`${directory} is open in a running Minecraft server on this Mac (pid ${holders.trim()}): stop it first`);
  }
}

export function parseManifest(output: string): Manifest {
  const entries = output.split("\0").filter(Boolean);
  return new Map(
    entries.map((entry) => {
      const match = entry.match(/^([0-9a-f]{64}) [ *]\.\/([\s\S]+)$/);
      if (!match) throw new Error("the server sent a malformed checksum list");
      return [match[2]!, match[1]!];
    }),
  );
}

export async function hashTree(directory: string): Promise<Manifest> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const manifest: Manifest = new Map();
  for (const entry of entries.filter((entry) => entry.isFile())) {
    const path = join(entry.parentPath, entry.name);
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
    manifest.set(relative(directory, path), hasher.digest("hex"));
  }
  return manifest;
}

export function verifyCopy(expected: Manifest, actual: Manifest): void {
  const files = [...expected.keys()];
  for (const required of ["mc.json", "server.properties"]) {
    if (!expected.has(required)) throw new Error(`the server's copy has no ${required}`);
  }
  if (!files.some((file) => file.endsWith("level.dat"))) throw new Error("the server's copy has no world in it");
  const wrong = files.filter((file) => actual.get(file) !== expected.get(file));
  const extra = [...actual.keys()].filter((file) => !expected.has(file));
  const bad = [...wrong, ...extra];
  if (bad.length) {
    throw new Error(`verification failed for ${bad.length} of ${files.length} files, including ${bad.slice(0, 3).join(", ")}`);
  }
}

function swapDirectories(a: string, b: string): void {
  const libc = dlopen("libSystem.B.dylib", {
    renamex_np: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
  });
  try {
    const path = (value: string) => Buffer.from(`${value}\0`);
    if (libc.symbols.renamex_np(path(a), path(b), RENAME_SWAP) !== 0) throw new Error(`could not swap ${a} with ${b}`);
  } finally {
    libc.close();
  }
}

export async function swapIn(home: string, name: string, incoming: string): Promise<void> {
  const paths = pathsFor(home);
  const current = paths.server(name);
  if (!(await exists(current))) return rename(incoming, current);

  await assertNotRunningLocally(current);
  const old = paths.old(name);
  await mkdir(old, { recursive: true });
  swapDirectories(incoming, current);
  await rename(incoming, join(old, timestamp()));

  const copies = (await readdir(old)).filter((entry) => STAMP.test(entry)).sort();
  for (const copy of copies.slice(0, -KEEP_OLD)) await rm(join(old, copy), { recursive: true });
}

export async function fillIncoming(
  home: string,
  name: string,
  fill: (incoming: string) => Promise<void>,
): Promise<string> {
  const incoming = pathsFor(home).incoming(name, timestamp());
  await mkdir(dirname(incoming), { recursive: true });
  await mkdir(incoming);
  try {
    await fill(incoming);
    return incoming;
  } catch (error) {
    await rm(incoming, { recursive: true, force: true });
    throw error;
  }
}
