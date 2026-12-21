import type { ServerConfig } from "./config.ts";

const FLAGS = [
  "-XX:+UseG1GC",
  "-XX:MaxGCPauseMillis=200",
  "-XX:+UnlockExperimentalVMOptions",
  "-XX:+DisableExplicitGC",
  "-XX:+AlwaysPreTouch",
  "-XX:G1NewSizePercent=30",
  "-XX:G1MaxNewSizePercent=40",
  "-XX:G1HeapRegionSize=8M",
  "-XX:G1ReservePercent=20",
  "-XX:G1MixedGCCountTarget=4",
  "-XX:InitiatingHeapOccupancyPercent=15",
  "-XX:G1MixedGCLiveThresholdPercent=90",
  "-XX:G1RSetUpdatingPauseTimePercent=5",
  "-XX:SurvivorRatio=32",
  "-XX:+PerfDisableSharedMem",
  "-XX:MaxTenuringThreshold=1",
];

export const javaArgs = ({ heap, jar, java }: Pick<ServerConfig, "heap" | "jar" | "java">): string =>
  [
    `-Xms${heap}G`,
    `-Xmx${heap}G`,
    ...FLAGS,
    ...(java >= 25 ? ["-XX:+UseCompactObjectHeaders"] : []),
    "-jar",
    jar,
    "--nogui",
  ].join(" ");
