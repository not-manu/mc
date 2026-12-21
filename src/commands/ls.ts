import { describeResources, listResources, listServers, type Resource } from "../cloud.ts";
import type { Context } from "../context.ts";
import { listLocal } from "../local.ts";
import { recordFor } from "../names.ts";
import { estimateCost, PRICES_CHECKED } from "../pricing.ts";

export type Row = {
  name: string;
  region: string;
  state: string;
  uptime: string;
  players: string;
  address: string;
  cost: string;
};

const NONE = "-";

function formatUptime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export async function collect(ctx: Context, now = new Date()): Promise<{ rows: Row[]; orphans: Resource[] }> {
  const [servers, resources, local] = await Promise.all([listServers(ctx), listResources(ctx), listLocal(ctx.home)]);
  const deployed = await Promise.all(
    servers.map(async (server): Promise<Row> => {
      const running = server.state === "running";
      const players = running && server.ip ? await ctx.ping(server.ip).catch(() => undefined) : undefined;
      const cost = estimateCost({ ...server, running }, now);
      return {
        name: server.name,
        region: server.region,
        state: server.state,
        uptime: running ? formatUptime(now.getTime() - server.launchedAt.getTime()) : NONE,
        players: players ? `${players.online}/${players.max}` : running ? "?" : NONE,
        address: `${recordFor(ctx.domain, server.name)}${server.ip ? ` (${server.ip})` : ""}`,
        cost: Number.isNaN(cost) ? "?" : `~$${cost.toFixed(2)}`,
      };
    }),
  );
  const names = new Set(servers.map((server) => server.name));
  const onlyLocal = local
    .filter((name) => !names.has(name))
    .map((name) => ({ name, region: NONE, state: "local", uptime: NONE, players: NONE, address: NONE, cost: NONE }));
  return { rows: [...deployed, ...onlyLocal], orphans: resources.filter((resource) => !names.has(resource.name)) };
}

export function formatRows(rows: Row[]): string {
  const header: Row = {
    name: "NAME",
    region: "REGION",
    state: "STATE",
    uptime: "UPTIME",
    players: "PLAYERS",
    address: "ADDRESS",
    cost: "EST. COST",
  };
  const keys = Object.keys(header) as (keyof Row)[];
  const widths = keys.map((key) => Math.max(...[header, ...rows].map((row) => row[key].length)));
  return [header, ...rows]
    .map((row) => keys.map((key, index) => row[key].padEnd(widths[index]!)).join("  ").trimEnd())
    .join("\n");
}

export async function list(ctx: Context): Promise<void> {
  const { rows, orphans } = await collect(ctx);
  if (!rows.length) ctx.log("No servers yet: run mc new <name>");
  else {
    ctx.log(formatRows(rows));
    ctx.log(
      `\nEstimates cover this session's uptime plus the disk since it was created. Earlier sessions, data transfer and tax are not included. Prices checked ${PRICES_CHECKED}.`,
    );
  }
  if (orphans.length) ctx.log(`\nWARNING: AWS resources with no server. Run mc rm <name> to clear them:\n${describeResources(orphans)}`);
}
