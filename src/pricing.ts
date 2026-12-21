import type { Region } from "./config.ts";

export const DISK_GB = 30;
export const PRICES_CHECKED = "2026-12-20";

const IPV4_HOURLY = 0.005;
const HOURS_PER_MONTH = 730;
const HOUR = 3_600_000;

const HOURLY: Record<Region, Record<string, number>> = {
  canada: { "m8g.large": 0.10006, "r8g.large": 0.12904, "m8g.xlarge": 0.20012, "m8g.2xlarge": 0.40024 },
  ireland: { "m8g.large": 0.10004, "r8g.large": 0.13184, "m8g.xlarge": 0.20008, "m8g.2xlarge": 0.40016 },
  frankfurt: { "m8g.large": 0.10754, "r8g.large": 0.14212, "m8g.xlarge": 0.21508, "m8g.2xlarge": 0.43016 },
  india: { "m8g.large": 0.06416, "r8g.large": 0.08258, "m8g.xlarge": 0.12832, "m8g.2xlarge": 0.25664 },
};

const DISK_GB_MONTH: Record<Region, number> = {
  canada: 0.088,
  ireland: 0.088,
  frankfurt: 0.0952,
  india: 0.0912,
};

export const hourlyCost = (region: Region, type: string): number =>
  (HOURLY[region][type] ?? Number.NaN) + IPV4_HOURLY;

export const monthlyDiskCost = (region: Region): number => DISK_GB * DISK_GB_MONTH[region];

export function estimateCost(
  server: { region: Region; type: string; running: boolean; launchedAt: Date; createdAt: Date },
  now: Date,
): number {
  const hoursSince = (date: Date) => Math.max(0, now.getTime() - date.getTime()) / HOUR;
  const compute = server.running ? hoursSince(server.launchedAt) * hourlyCost(server.region, server.type) : 0;
  return compute + (hoursSince(server.createdAt) / HOURS_PER_MONTH) * monthlyDiskCost(server.region);
}
