import { rm as removePath } from "node:fs/promises";
import {
  byName,
  describeResources,
  destroyResources,
  findServer,
  listResources,
  type Server,
  sweep,
} from "../cloud.ts";
import { pathsFor, type Region } from "../config.ts";
import { type Context, uninterruptible } from "../context.ts";
import type { Dns } from "../dns.ts";
import { messageOf } from "../errors.ts";
import { assertNotRunningLocally } from "../local.ts";
import { recordFor } from "../names.ts";
import { CTL, downloadCopy, openSession, putBack } from "../session.ts";

const DISPOSABLE = new Set(["security-group", "key-pair"]);

export async function remove(ctx: Context, name: string): Promise<void> {
  const record = recordFor(ctx.domain, name);
  const dns = await ctx.dns();
  const directory = pathsFor(ctx.home).server(name);
  const server = await findServer(ctx, name);
  if (server) {
    await assertNotRunningLocally(directory);
    await saveWorld(ctx, server);
    ctx.log(`Saved and verified ${directory}. Deleting the server.`);
    await erase(uninterruptible(ctx), name, [server.region], [server.id], dns, record);
  } else {
    await eraseLeftovers(ctx, name, dns, record);
  }
  ctx.log(`${name} is gone from AWS and DNS.`);
}

async function saveWorld(ctx: Context, found: Server): Promise<void> {
  try {
    const { server, remote, started } = await openSession(ctx, found);
    try {
      if (started) await remote.run(`${CTL} ready`);
      ctx.log("Stopping Minecraft");
      await remote.run(`${CTL} stop`);
      await downloadCopy(ctx, found.name, remote);
    } catch (error) {
      await putBack(uninterruptible(ctx), server, started);
      throw error;
    }
  } catch (error) {
    throw new Error(
      `nothing was deleted, because the world could not be saved: ${messageOf(error)}\nIf this server never finished deploying, the copy on this Mac is still the original: terminate ${found.id} in ${found.region} in the AWS console, then run mc rm ${found.name} again.`,
    );
  }
}

async function eraseLeftovers(ctx: Context, name: string, dns: Dns, record: string): Promise<void> {
  const [resources, records] = await Promise.all([listResources(ctx, byName(name)), dns.find(record)]);
  if (!resources.length && !records.length) throw new Error(`nothing named ${name} in AWS or DNS`);
  const precious = resources.filter((resource) => !DISPOSABLE.has(resource.type));
  if (precious.length) {
    throw new Error(`${name} has no instance, but these may hold data, so nothing was deleted:\n${describeResources(precious)}`);
  }
  const regions = [...new Set(resources.map((resource) => resource.region))];
  await erase(uninterruptible(ctx), name, regions, [], dns, record);
}

async function erase(
  ctx: Context,
  name: string,
  regions: Region[],
  instanceIds: string[],
  dns: Dns,
  record: string,
): Promise<void> {
  const problems: string[] = [];
  const attempt = (task: () => Promise<void>) => task().catch((error) => void problems.push(messageOf(error)));

  for (const region of regions) await attempt(() => destroyResources(ctx, region, byName(name), instanceIds));
  await attempt(() => dns.remove(record));
  await attempt(async () => {
    ctx.log("Checking all four regions for leftovers");
    const [left, records] = [await sweep(ctx, byName(name)), await dns.find(record)];
    if (left.length) problems.push(`left in AWS:\n${describeResources(left)}`);
    if (records.length) problems.push(`left in DNS: ${record}`);
  });
  if (problems.length) {
    throw new Error(`the world is saved, but not everything was removed. Run mc rm ${name} again.\n${problems.join("\n")}`);
  }
  await removePath(pathsFor(ctx.home).state(name), { recursive: true, force: true });
}
