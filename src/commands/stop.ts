import { findServer, type Server, stopServer, waitForState } from "../cloud.ts";
import { pathsFor } from "../config.ts";
import { type Context, uninterruptible } from "../context.ts";
import { messageOf } from "../errors.ts";
import { assertNotRunningLocally } from "../local.ts";
import { assertName } from "../names.ts";
import { monthlyDiskCost } from "../pricing.ts";
import { CTL, downloadCopy, openSession } from "../session.ts";

export async function stop(ctx: Context, name: string): Promise<void> {
  const server = await findServer(ctx, assertName(name));
  if (!server) throw new Error(`no deployed server named ${name}`);
  if (server.state === "stopped") return ctx.log(`${name} is already stopped.`);
  if (server.state === "shutting-down") throw new Error(`${name} is already being terminated`);

  const problem = server.state === "stopping" ? undefined : await saveThenStop(ctx, server);
  await waitForState(uninterruptible(ctx), server.region, server.id, "stopped");
  if (problem) {
    throw new Error(`${name} is stopped, but the world was not copied to this Mac. It is still on the server's disk in AWS: ${problem}`);
  }
  ctx.log(
    `${name} is stopped. Its disk costs about $${monthlyDiskCost(server.region).toFixed(2)}/month until mc rm. Start it again with mc deploy ${name}.`,
  );
}

async function saveThenStop(ctx: Context, server: Server): Promise<string | undefined> {
  try {
    await assertNotRunningLocally(pathsFor(ctx.home).server(server.name));
    const { remote } = await openSession(ctx, server);
    ctx.log("Stopping Minecraft");
    await remote.run(`${CTL} stop`);
    await downloadCopy(ctx, server.name, remote);
  } catch (error) {
    return messageOf(error);
  } finally {
    ctx.log("Stopping the server");
    await stopServer(ctx, server);
  }
}
