import { chmod, mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULTS, parseHeap, parseRegion, parseSize, pathsFor, saveConfig, type ServerConfig, SIZES } from "../config.ts";
import type { Context } from "../context.ts";
import { javaArgs } from "../java.ts";
import { exists, fillIncoming } from "../local.ts";
import { downloadJar, latestStable, lookupPlayer } from "../paper.ts";
import { enforceProperties } from "../properties.ts";

export type NewOptions = {
  version?: string;
  region?: string;
  size?: string;
  heap?: string;
  allow: string[];
  acceptEula(): boolean;
};

export async function createLocal(
  ctx: Pick<Context, "home" | "log">,
  name: string,
  options: NewOptions,
): Promise<ServerConfig> {
  const paths = pathsFor(ctx.home);
  const target = paths.server(name);
  if (await exists(target)) throw new Error(`${target} already exists`);
  const region = parseRegion(options.region ?? DEFAULTS.region);
  const size = parseSize(options.size ?? DEFAULTS.size);
  const heap = parseHeap(options.heap ?? SIZES[size].heap, size);
  if (!options.acceptEula()) {
    throw new Error("the Minecraft EULA was not accepted: read https://aka.ms/MinecraftEULA, then answer yes or pass --accept-eula");
  }

  const version = options.version ?? DEFAULTS.version;
  const [build, whitelist] = await Promise.all([latestStable(version), Promise.all(options.allow.map(lookupPlayer))]);
  const config: ServerConfig = { name, region, size, heap, version, build: build.id, java: build.java, jar: build.jar };

  ctx.log(`Downloading Paper ${version} build ${build.id}`);
  const staged = await fillIncoming(ctx.home, name, async (directory) => {
    await downloadJar(build, join(directory, build.jar));
    await saveConfig(join(directory, "mc.json"), config);
    await Bun.write(join(directory, "eula.txt"), "eula=true\n");
    await Bun.write(join(directory, "whitelist.json"), `${JSON.stringify(whitelist, null, 2)}\n`);
    await Bun.write(join(directory, "server.properties"), enforceProperties(`motd=${name}\nlevel-name=world\n`));
    await chmod(join(directory, "server.properties"), 0o600);
    await Bun.write(join(directory, "start.sh"), `#!/bin/sh\ncd "$(dirname "$0")"\nexec java ${javaArgs(config)}\n`);
    await chmod(join(directory, "start.sh"), 0o755);
  });
  await mkdir(dirname(target), { recursive: true });
  await rename(staged, target);

  ctx.log(`Created ${target} (Paper ${version} build ${build.id}, needs Java ${build.java} or newer)`);
  if (!whitelist.length) ctx.log("The whitelist is empty, so nobody can join yet: pass --allow <player,...> next time or edit whitelist.json");
  return config;
}
