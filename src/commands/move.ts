import { rename, rm } from "node:fs/promises";
import { byName, describeResources, destroyResources, findServer, listResources, type Server, sweep } from "../cloud.ts";
import { loadConfig, parseRegion, pathsFor, type Region, saveConfig } from "../config.ts";
import { type Context, uninterruptible } from "../context.ts";
import { messageOf } from "../errors.ts";
import { assertNotRunningLocally } from "../local.ts";
import { recordFor } from "../names.ts";
import { discard, newLaunch, provision, retireState, upload, uploadAndStart } from "../provision.ts";
import { CTL, directHint, downloadCopy, openSession, putBack } from "../session.ts";

export async function move(ctx: Context, name: string, destination: string): Promise<void> {
  const record = recordFor(ctx.domain, name);
  const region = parseRegion(destination);
  const dns = await ctx.dns();
  const found = await findServer(ctx, name);
  if (!found) throw new Error(`no deployed server named ${name}: run mc deploy ${name} --region ${region}`);
  if (found.region === region) throw new Error(`${name} is already in ${region}`);
  await assertClear(ctx, name, region);

  const paths = pathsFor(ctx.home);
  await assertNotRunningLocally(paths.server(name));
  const before = await loadConfig(ctx.home, name);
  const after = { ...before, region };
  const nextState = paths.nextState(name);
  await rm(nextState, { recursive: true, force: true });

  const launch = newLaunch();
  const { server: old, remote, started } = await openSession(ctx, found);
  let dnsTouched = false;
  let ip = "";
  try {
    await remote.run(`${CTL} ready`);
    const next = await provision(ctx, after, nextState, launch);
    ip = next.server.ip!;
    ctx.log("Copying most of it across while people can still play");
    await downloadCopy(ctx, name, remote);
    await upload(ctx, name, next.remote);
    ctx.log(`Stopping Minecraft in ${old.region}`);
    dnsTouched = true;
    await dns.set(record, ip);
    await remote.run(`${CTL} stop`);
    await downloadCopy(ctx, name, remote);
    await saveConfig(paths.config(name), after);
    await uploadAndStart(ctx, name, next.remote);
    await ctx.ping(ip);
  } catch (error) {
    ctx.log(`Move failed, going back to ${old.region}`);
    const safe = uninterruptible(ctx);
    await saveConfig(paths.config(name), before);
    await putBack(safe, old, started);
    const problems = await discard(safe, region, launch, dnsTouched ? () => dns.set(record, old.ip!) : undefined);
    if (problems.length) {
      throw new Error(
        `move failed: ${messageOf(error)}\nCLEANUP IN ${region} ALSO FAILED, this may still cost money. Check the AWS console:\n${problems.join("\n")}`,
      );
    }
    await rm(nextState, { recursive: true, force: true });
    throw new Error(`move failed, ${name} is still in ${old.region}: ${messageOf(error)}`);
  }

  await retireState(ctx.home, name);
  await rename(nextState, paths.state(name));
  const safe = uninterruptible(ctx);
  await ctx.connect(paths.state(name), name, ip, safe.signal);
  ctx.log(`${name} is up in ${region} at ${record}. ${directHint(ip)}`);
  ctx.log(`Deleting the old server in ${old.region}`);
  await deleteOld(safe, old, region);
  ctx.log(`${name} has moved to ${region}, and nothing is left in ${old.region}.`);
}

async function assertClear(ctx: Context, name: string, region: Region): Promise<void> {
  const leftovers = await listResources(ctx, byName(name), [region]);
  if (leftovers.length) throw new Error(`${name} already has resources in ${region}:\n${describeResources(leftovers)}`);
}

async function deleteOld(ctx: Context, old: Server, region: Region): Promise<void> {
  try {
    await destroyResources(ctx, old.region, byName(old.name), [old.id]);
    const left = await sweep(ctx, byName(old.name), [old.region]);
    if (left.length) throw new Error(`left behind:\n${describeResources(left)}`);
  } catch (error) {
    throw new Error(
      `${old.name} now runs in ${region}, but the old server ${old.id} in ${old.region} was not fully deleted and may still cost money. Delete it in the AWS console: ${messageOf(error)}`,
    );
  }
}
