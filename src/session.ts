import {
  allowSshFromHere,
  findServer,
  poll,
  type Server,
  startServer,
  stopServer,
  waitForState,
} from "./cloud.ts";
import { pathsFor } from "./config.ts";
import type { Context } from "./context.ts";
import { messageOf } from "./errors.ts";
import { exists, fillIncoming, hashTree, parseManifest, swapIn, verifyCopy } from "./local.ts";
import { assertName } from "./names.ts";
import { assertKey, type Remote } from "./remote.ts";

export const CTL = "sudo /opt/mc/ctl";

export const directHint = (ip: string): string =>
  `If the address does not work yet, your network still remembers the old one: join ${ip} for now.`;

export type Session = { server: Server; remote: Remote; started: boolean };

export async function openRemote(
  ctx: Context,
  server: Server,
  stateDir = pathsFor(ctx.home).state(server.name),
): Promise<Remote> {
  const remote = await ctx.connect(stateDir, server.name, server.ip!, ctx.signal);
  let lastError: unknown;
  await poll(ctx, `SSH on ${server.name}`, { every: 5, limit: 180 }, () =>
    remote.run("true").then(
      () => true,
      (error) => {
        lastError = error;
        return undefined;
      },
    ),
  ).catch((error) => {
    throw new Error(`${error.message}: ${lastError instanceof Error ? lastError.message : "no reply"}`);
  });
  return remote;
}

export async function openRunning(ctx: Context, name: string): Promise<Remote> {
  const server = await findServer(ctx, assertName(name));
  if (!server) throw new Error(`no deployed server named ${name}: run mc deploy ${name}`);
  if (server.state !== "running") throw new Error(`${name} is ${server.state}, not running: start it with mc deploy ${name}`);
  await assertKey(pathsFor(ctx.home).state(name), name);
  await allowSshFromHere(ctx, server);
  return openRemote(ctx, server);
}

export async function openSession(ctx: Context, found: Server): Promise<Session> {
  await assertKey(pathsFor(ctx.home).state(found.name), found.name);
  if (found.state === "shutting-down") throw new Error(`${found.name} is already being terminated`);
  if (found.state === "stopping") await waitForState(ctx, found.region, found.id, "stopped");
  const started = found.state === "stopped" || found.state === "stopping";
  if (started) {
    ctx.log(`Starting ${found.name} (${found.type} in ${found.region})`);
    await startServer(ctx, found);
  }
  try {
    const server = (await waitForState(ctx, found.region, found.id, "running"))!;
    await allowSshFromHere(ctx, server);
    return { server, remote: await openRemote(ctx, server), started };
  } catch (error) {
    if (started) await stopServer(ctx, found);
    throw error;
  }
}

export async function putBack(ctx: Context, server: Server, started: boolean): Promise<void> {
  try {
    if (started) await stopServer(ctx, server);
    else await (await openRemote(ctx, server)).run(`${CTL} start`);
  } catch (error) {
    ctx.log(`Could not put ${server.name} back how it was: ${messageOf(error)}`);
  }
}

export async function downloadCopy(ctx: Context, name: string, remote: Remote): Promise<void> {
  const current = pathsFor(ctx.home).server(name);
  const incoming = await fillIncoming(ctx.home, name, async (directory) => {
    ctx.log("Taking a consistent snapshot on the server");
    await remote.run(`${CTL} snapshot`);
    const expected = parseManifest(await remote.run(`${CTL} manifest`));
    ctx.log(`Downloading what changed in ${expected.size} files`);
    await remote.download("/srv/snapshot", directory, (await exists(current)) ? current : undefined);
    ctx.log("Verifying checksums");
    verifyCopy(expected, await hashTree(directory));
  });
  await swapIn(ctx.home, name, incoming);
  await remote.run(`${CTL} clean`).catch(() => ctx.log("Could not remove the server's temporary snapshot"));
}
