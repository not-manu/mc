import { findServer, stopServer } from "../cloud.ts";
import { pathsFor } from "../config.ts";
import type { Context } from "../context.ts";
import { assertNotRunningLocally } from "../local.ts";
import { assertName } from "../names.ts";
import { CTL, downloadCopy, openSession } from "../session.ts";

export async function pull(ctx: Context, name: string): Promise<void> {
  const directory = pathsFor(ctx.home).server(assertName(name));
  const found = await findServer(ctx, name);
  if (!found) throw new Error(`no deployed server named ${name}`);
  await assertNotRunningLocally(directory);

  const { server, remote, started } = await openSession(ctx, found);
  try {
    if (started) await remote.run(`${CTL} ready`);
    await downloadCopy(ctx, name, remote);
  } finally {
    if (started) {
      ctx.log(`Stopping ${name} again`);
      await stopServer(ctx, server);
    }
  }
  ctx.log(`Pulled ${name} into ${directory}`);
}
