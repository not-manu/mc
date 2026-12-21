import { isIPv4 } from "node:net";
import { EC2Client } from "@aws-sdk/client-ec2";
import { SSMClient } from "@aws-sdk/client-ssm";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { type Region, REGIONS } from "./config.ts";
import { createDns, type Dns, readToken } from "./dns.ts";
import { type Players, pingServer } from "./ping.ts";
import { connect, type Remote } from "./remote.ts";
import type { Settings } from "./settings.ts";

export type Context = Settings & {
  ec2(region: Region): EC2Client;
  ssm(region: Region): SSMClient;
  dns(): Promise<Dns>;
  connect(stateDir: string, name: string, ip: string, signal: AbortSignal): Promise<Remote>;
  ping(host: string): Promise<Players>;
  publicIp(): Promise<string>;
  sleep(ms: number): Promise<void>;
  log(message: string): void;
  signal: AbortSignal;
};

export const uninterruptible = (ctx: Context): Context => ({ ...ctx, signal: new AbortController().signal });

async function publicIp(): Promise<string> {
  const response = await fetch("https://checkip.amazonaws.com", { headers: { "User-Agent": "mc-cli" } });
  const ip = (await response.text()).trim();
  if (!response.ok || !isIPv4(ip)) throw new Error("could not find this Mac's public IPv4 address");
  return ip;
}

function perRegion<T>(create: (region: string) => T): (region: Region) => T {
  const clients = new Map<Region, T>();
  return (region) => {
    const client = clients.get(region) ?? create(REGIONS[region]);
    clients.set(region, client);
    return client;
  };
}

export function createContext(options: Settings & { profile?: string; signal: AbortSignal }): Context {
  const credentials = fromNodeProviderChain({ profile: options.profile });
  return {
    home: options.home,
    domain: options.domain,
    ec2: perRegion((region) => new EC2Client({ region, credentials })),
    ssm: perRegion((region) => new SSMClient({ region, credentials })),
    dns: async () => createDns(await readToken(), options.domain),
    connect: (stateDir, name, ip, signal) => connect(stateDir, name, { ip }, signal),
    ping: pingServer,
    publicIp,
    sleep: Bun.sleep,
    log: (message) => console.log(message),
    signal: options.signal,
  };
}
