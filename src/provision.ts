import { mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import {
  byDeploy,
  createServer,
  describeResources,
  destroyResources,
  listServers,
  readHostKey,
  type Server,
  sweep,
  waitForState,
} from "./cloud.ts";
import { pathsFor, type Region, type ServerConfig, SIZES, timestamp } from "./config.ts";
import type { Context } from "./context.ts";
import { messageOf } from "./errors.ts";
import { exists } from "./local.ts";
import { hourlyCost, monthlyDiskCost } from "./pricing.ts";
import { createKey, pinHostKey, type Remote } from "./remote.ts";
import { CTL, openRemote } from "./session.ts";

export type Launch = { deployId: string; instanceId?: string };

export const newLaunch = (): Launch => ({ deployId: crypto.randomUUID() });

export async function provision(
  ctx: Context,
  config: ServerConfig,
  stateDir: string,
  launch: Launch,
): Promise<{ server: Server; remote: Remote }> {
  const { name, region } = config;
  const type = SIZES[config.size].type;
  ctx.log(
    `Creating ${type} in ${region}: about $${hourlyCost(region, type).toFixed(3)}/hour while running, plus $${monthlyDiskCost(region).toFixed(2)}/month for the disk until mc rm`,
  );
  launch.instanceId = await createServer(ctx, config, await createKey(stateDir, name), launch.deployId);
  const server = (await waitForState(ctx, region, launch.instanceId, "running"))!;

  ctx.log("Waiting for the server's SSH host key");
  await pinHostKey(stateDir, name, await readHostKey(ctx, server));
  const remote = await openRemote(ctx, server, stateDir);
  ctx.log("Waiting for Java to install");
  await remote.run(
    "cloud-init status --wait >/dev/null; test -e /opt/mc/bootstrapped || { sudo tail -n 40 /var/log/cloud-init-output.log >&2; exit 1; }",
  );
  return { server, remote };
}

export async function upload(ctx: Context, name: string, remote: Remote): Promise<void> {
  ctx.log("Uploading");
  await remote.upload(pathsFor(ctx.home).server(name), "/srv/minecraft");
}

export async function uploadAndStart(ctx: Context, name: string, remote: Remote): Promise<void> {
  await upload(ctx, name, remote);
  ctx.log("Starting Minecraft");
  await remote.run(`${CTL} start`);
}

export async function discard(
  ctx: Context,
  region: Region,
  { deployId, instanceId }: Launch,
  undoDns?: () => Promise<void>,
): Promise<string[]> {
  const problems: string[] = [];
  const attempt = (task: () => Promise<void>) => task().catch((error) => void problems.push(messageOf(error)));

  await attempt(async () => {
    if (!instanceId) await ctx.sleep(10_000);
    const found = (await listServers(ctx, byDeploy(deployId))).map((server) => server.id);
    const ids = new Set([...found, ...(instanceId ? [instanceId] : [])]);
    await destroyResources(ctx, region, byDeploy(deployId), [...ids]);
  });
  if (undoDns) await attempt(undoDns);
  await attempt(async () => {
    const left = await sweep(ctx, byDeploy(deployId));
    if (left.length) throw new Error(describeResources(left));
  });
  return problems;
}

export async function retireState(home: string, name: string): Promise<void> {
  const paths = pathsFor(home);
  if (!(await exists(paths.state(name)))) return;
  const retired = paths.retiredState(name, timestamp());
  await mkdir(dirname(retired), { recursive: true });
  await rename(paths.state(name), retired);
}
