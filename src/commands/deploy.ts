import { chmod, rm } from "node:fs/promises";
import { byName, describeResources, findServer, listResources, type Server, stopServer } from "../cloud.ts";
import {
  loadConfig,
  parseHeap,
  parseRegion,
  parseSize,
  pathsFor,
  saveConfig,
  type ServerConfig,
  SIZES,
} from "../config.ts";
import { type Context, uninterruptible } from "../context.ts";
import type { Dns } from "../dns.ts";
import { messageOf } from "../errors.ts";
import { assertNotRunningLocally, exists } from "../local.ts";
import { recordFor } from "../names.ts";
import { enforceProperties } from "../properties.ts";
import { discard, newLaunch, provision, retireState, uploadAndStart } from "../provision.ts";
import { sshConfigFile } from "../remote.ts";
import { CTL, directHint, openSession } from "../session.ts";

export type DeployOptions = { region?: string; size?: string; heap?: string };

export async function deploy(ctx: Context, name: string, options: DeployOptions): Promise<void> {
  const record = recordFor(ctx.domain, name);
  const dns = await ctx.dns();
  const server = await findServer(ctx, name);
  if (server) await resume(ctx, server, options, dns, record);
  else await launch(ctx, await prepare(ctx, name, options), dns, record);
  ctx.log(`${name} is up at ${record}. It stops itself after 15 minutes with no players.`);
}

async function resume(ctx: Context, found: Server, options: DeployOptions, dns: Dns, record: string): Promise<void> {
  if (found.state !== "stopped" && found.state !== "stopping") {
    throw new Error(`${found.name} is already deployed in ${found.region} (${found.state}): refusing a second deploy`);
  }
  const wrongSize = options.size && SIZES[parseSize(options.size)].type !== found.type;
  if ((options.region && parseRegion(options.region) !== found.region) || wrongSize || options.heap) {
    throw new Error(`${found.name} already exists as ${found.type} in ${found.region}: use mc move to change region. Changing size or heap is not supported yet`);
  }
  const { server, remote } = await openSession(ctx, found);
  try {
    await dns.set(record, server.ip!);
    ctx.log("Waiting for Minecraft");
    await remote.run(`${CTL} ready`);
    ctx.log(directHint(server.ip!));
  } catch (error) {
    await stopServer(ctx, server);
    throw error;
  }
}

async function prepare(ctx: Context, name: string, options: DeployOptions): Promise<ServerConfig> {
  const leftovers = await listResources(ctx, byName(name));
  if (leftovers.length) {
    throw new Error(`${name} has leftovers in AWS, run mc rm ${name} first:\n${describeResources(leftovers)}`);
  }
  const paths = pathsFor(ctx.home);
  const saved = await loadConfig(ctx.home, name);
  await assertNotRunningLocally(paths.server(name));
  const size = parseSize(options.size ?? saved.size);
  const heap = parseHeap(options.heap ?? (size === saved.size ? saved.heap : SIZES[size].heap), size);
  const config = { ...saved, region: parseRegion(options.region ?? saved.region), size, heap };
  if (!(await exists(`${paths.server(name)}/${config.jar}`))) throw new Error(`${config.jar} is missing from ${paths.server(name)}`);

  const properties = Bun.file(paths.properties(name));
  await Bun.write(paths.properties(name), enforceProperties((await properties.exists()) ? await properties.text() : ""));
  await chmod(paths.properties(name), 0o600);
  await saveConfig(paths.config(name), config);
  return config;
}

async function launch(ctx: Context, config: ServerConfig, dns: Dns, record: string): Promise<void> {
  const { name, region } = config;
  const stateDir = pathsFor(ctx.home).state(name);
  const attempt = newLaunch();
  let dnsTouched = false;

  await retireState(ctx.home, name);
  try {
    const { server, remote } = await provision(ctx, config, stateDir, attempt);
    dnsTouched = true;
    await dns.set(record, server.ip!);
    await uploadAndStart(ctx, name, remote);
    ctx.log(`To run a console command: ssh -F ${sshConfigFile(stateDir)} mc-${name} sudo /opt/mc/rcon <command>`);
  } catch (error) {
    ctx.log("Deploy failed, removing everything it created");
    const problems = await discard(uninterruptible(ctx), region, attempt, dnsTouched ? () => dns.remove(record) : undefined);
    if (problems.length) {
      throw new Error(
        `deploy failed: ${messageOf(error)}\nCLEANUP ALSO FAILED, this may still cost money. Check the AWS console:\n${problems.join("\n")}`,
      );
    }
    await rm(stateDir, { recursive: true, force: true });
    throw new Error(`deploy failed and everything it created was removed: ${messageOf(error)}`);
  }
}
