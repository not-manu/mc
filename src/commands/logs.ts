import { clean, recentLog } from "../console.ts";
import type { Context } from "../context.ts";
import { openRunning } from "../session.ts";

export async function logs(ctx: Context, name: string, lines = "100"): Promise<void> {
  const count = Number(lines);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`--lines must be a positive whole number, not ${JSON.stringify(lines)}`);
  }
  const remote = await openRunning(ctx, name);
  ctx.log(clean(await remote.run(recentLog(count))));
}
