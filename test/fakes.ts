import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { EC2Client } from "@aws-sdk/client-ec2";
import type { SSMClient } from "@aws-sdk/client-ssm";
import { type Region, REGIONS, saveConfig, type ServerConfig } from "../src/config.ts";
import { RCON } from "../src/console.ts";
import type { Context } from "../src/context.ts";
import type { Dns } from "../src/dns.ts";
import { hashTree } from "../src/local.ts";
import type { Remote } from "../src/remote.ts";
import { scratch } from "./scratch.ts";

type Input = Record<string, any>;
type Tags = Record<string, string>;
type FakeInstance = { id: string; state: string; ip?: string; tags: Tags; type: string; launchedAt: Date; createdAt: Date };

export const HOST_KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"B".repeat(43)}`;

const failure = (name: string, message = name) => Object.assign(new Error(message), { name });

const readTags = (input: Input, type: string): Tags =>
  Object.fromEntries(
    (input.TagSpecifications ?? [])
      .filter((spec: Input) => spec.ResourceType === type)
      .flatMap((spec: Input) => spec.Tags.map((tag: Input) => [tag.Key, tag.Value])),
  );

const writeTags = (tags: Tags) => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

const matches = (tags: Tags, filters: Input[] = []): boolean =>
  filters
    .filter((filter) => filter.Name.startsWith("tag:"))
    .every((filter) => filter.Values.includes(tags[filter.Name.slice(4)]));

export class FakeRegion {
  instances = new Map<string, FakeInstance>();
  groups = new Map<string, { tags: Tags; permissions: Input[] }>();
  keys = new Map<string, Tags>();
  volumes = new Map<string, Tags>();
  calls: { name: string; input: Input }[] = [];
  failOn = new Map<string, Error>();
  private next = 1;

  constructor(private readonly region: Region) {}

  addServer(name: string, state = "running"): string {
    const tags = { "managed-by": "mc", "mc-name": name, "mc-deploy": "old" };
    const id = `i-${this.region}-${this.next++}`;
    const now = new Date();
    this.instances.set(id, { id, state, tags, type: "m8g.large", ip: state === "running" ? "3.3.3.3" : undefined, launchedAt: now, createdAt: now });
    this.groups.set(`sg-${name}`, { tags, permissions: [{ FromPort: 22, IpRanges: [{ CidrIp: "9.9.9.9/32" }] }] });
    this.keys.set(`key-${name}`, tags);
    return id;
  }

  names = (): string[] => this.calls.map((call) => call.name);
  input = (name: string): Input => this.calls.find((call) => call.name === name)!.input;

  send = async (command: { constructor: { name: string }; input: Input }): Promise<unknown> => {
    const name = command.constructor.name.replace(/Command$/, "");
    const input = command.input;
    this.calls.push({ name, input });
    const planned = this.failOn.get(name);
    if (planned) throw planned;
    switch (name) {
      case "DescribeInstances": {
        const found = [...this.instances.values()].filter((instance) =>
          input.InstanceIds ? input.InstanceIds.includes(instance.id) : matches(instance.tags, input.Filters),
        );
        return {
          Reservations: found.map((instance) => ({
            Instances: [
              {
                InstanceId: instance.id,
                InstanceType: instance.type,
                State: { Name: instance.state },
                PublicIpAddress: instance.ip,
                LaunchTime: instance.launchedAt,
                Tags: writeTags(instance.tags),
                SecurityGroups: [{ GroupId: `sg-${instance.tags["mc-name"]}` }],
                BlockDeviceMappings: [{ Ebs: { AttachTime: instance.createdAt } }],
              },
            ],
          })),
        };
      }
      case "DescribeVolumes":
        return {
          Volumes: [...this.volumes]
            .filter(([, tags]) => matches(tags, input.Filters))
            .map(([VolumeId, tags]) => ({ VolumeId, Tags: writeTags(tags) })),
        };
      case "DescribeNetworkInterfaces":
        return { NetworkInterfaces: [] };
      case "DescribeInstanceTypeOfferings":
        return { InstanceTypeOfferings: [{ Location: "zone-b" }] };
      case "DescribeSubnets":
        return {
          Subnets: [
            { SubnetId: "subnet-a", VpcId: "vpc", AvailabilityZone: "zone-a" },
            { SubnetId: "subnet-b", VpcId: "vpc", AvailabilityZone: "zone-b" },
          ],
        };
      case "CreateSecurityGroup": {
        const tags = readTags(input, "security-group");
        const id = `sg-${tags["mc-name"]}`;
        if (this.groups.has(id)) throw failure("InvalidGroup.Duplicate");
        this.groups.set(id, { tags, permissions: [] });
        return { GroupId: id };
      }
      case "AuthorizeSecurityGroupIngress":
        this.groups.get(input.GroupId)!.permissions.push(...input.IpPermissions);
        return {};
      case "RevokeSecurityGroupIngress": {
        const group = this.groups.get(input.GroupId)!;
        const gone = input.IpPermissions[0].IpRanges.map((range: Input) => range.CidrIp);
        group.permissions = group.permissions.filter((rule) => !gone.includes(rule.IpRanges[0].CidrIp));
        return {};
      }
      case "DescribeSecurityGroups":
        return {
          SecurityGroups: [...this.groups]
            .filter(([id, group]) => (input.GroupIds ? input.GroupIds.includes(id) : matches(group.tags, input.Filters)))
            .map(([GroupId, group]) => ({ GroupId, Tags: writeTags(group.tags), IpPermissions: group.permissions })),
        };
      case "DeleteSecurityGroup":
        this.groups.delete(input.GroupId);
        return {};
      case "ImportKeyPair": {
        const tags = readTags(input, "key-pair");
        this.keys.set(`key-${tags["mc-name"]}`, tags);
        return {};
      }
      case "DescribeKeyPairs":
        return { KeyPairs: [...this.keys].filter(([, tags]) => matches(tags, input.Filters)).map(([KeyPairId, tags]) => ({ KeyPairId, Tags: writeTags(tags) })) };
      case "DeleteKeyPair":
        this.keys.delete(input.KeyPairId);
        return {};
      case "RunInstances": {
        const id = `i-${this.region}-${this.next++}`;
        const now = new Date();
        this.instances.set(id, { id, state: "running", ip: "3.3.3.3", tags: readTags(input, "instance"), type: input.InstanceType, launchedAt: now, createdAt: now });
        return { Instances: [{ InstanceId: id }] };
      }
      case "StartInstances":
        for (const id of input.InstanceIds) Object.assign(this.instances.get(id)!, { state: "running", ip: "4.4.4.4" });
        return {};
      case "StopInstances":
        for (const id of input.InstanceIds) Object.assign(this.instances.get(id)!, { state: "stopped", ip: undefined });
        return {};
      case "TerminateInstances":
        for (const id of input.InstanceIds) Object.assign(this.instances.get(id)!, { state: "terminated", ip: undefined });
        return {};
      case "GetConsoleOutput":
        return { Output: Buffer.from(`[ 9.1] boot\r\nmc host key: ${HOST_KEY} root@host\r\n`).toString("base64") };
      default:
        throw new Error(`the fake has no ${name}`);
    }
  };
}

export class FakeRemote implements Remote {
  commands: string[] = [];
  uploads: string[] = [];
  failOn: string | undefined;
  corrupt = false;
  replies: Record<string, string> = {};
  programs = { log: "echo ready; exec sleep 60", rcon: "while read -r line; do echo \"ran $line\"; done" };
  opened: Bun.Subprocess[] = [];
  files: Record<string, string> = { "mc.json": "{}", "server.properties": "a=b\n", "world/level.dat": "cloud world" };

  async run(command: string): Promise<string> {
    this.commands.push(command);
    if (this.failOn && command.includes(this.failOn)) throw new Error(`${this.failOn} broke`);
    const reply = Object.entries(this.replies).find(([part]) => command.includes(part));
    if (reply) return reply[1];
    if (!command.endsWith("manifest")) return "";
    const directory = await scratch("remote-");
    await this.fill(directory);
    return [...(await hashTree(directory))].map(([path, hash]) => `${hash}  ./${path}\0`).join("");
  }

  open(command: string) {
    this.commands.push(command);
    const program = command === RCON ? this.programs.rcon : this.programs.log;
    const child = Bun.spawn(["/bin/bash", "-c", program], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.opened.push(child);
    return child;
  }

  async upload(localDir: string): Promise<void> {
    if (this.failOn === "upload") throw new Error("upload broke");
    this.uploads.push(localDir);
  }

  async download(_: string, localDir: string): Promise<void> {
    if (this.failOn === "download") throw new Error("download broke");
    await this.fill(localDir);
    if (this.corrupt) await Bun.write(join(localDir, "world/level.dat"), "damaged");
  }

  private async fill(directory: string): Promise<void> {
    for (const [path, text] of Object.entries(this.files)) await Bun.write(join(directory, path), text);
  }
}

export class FakeDns implements Dns {
  records = new Map<string, string>();
  failOn: "set" | "remove" | undefined;
  find = async (record: string) =>
    this.records.has(record) ? [{ id: "1", name: record, type: "A", content: this.records.get(record)! }] : [];
  set = async (record: string, ip: string) => {
    if (this.failOn === "set") throw new Error("dns broke");
    this.records.set(record, ip);
  };
  remove = async (record: string) => {
    if (this.failOn === "remove") throw new Error("dns broke");
    this.records.delete(record);
  };
}

export const CONFIG: ServerConfig = {
  name: "survival",
  region: "canada",
  size: "normal",
  heap: 5,
  version: "26.3",
  build: 277,
  java: 25,
  jar: "paper-26.3-277.jar",
};

export async function createWorld() {
  const home = await scratch("home-");
  const regions = Object.fromEntries(
    Object.keys(REGIONS).map((region) => [region, new FakeRegion(region as Region)]),
  ) as Record<Region, FakeRegion>;
  const remote = new FakeRemote();
  const dns = new FakeDns();
  const logs: string[] = [];
  const connections: string[] = [];
  const interrupt = new AbortController();
  const ctx: Context = {
    home,
    domain: "mc.example.com",
    ec2: (region) => regions[region] as unknown as EC2Client,
    ssm: () => ({ send: async () => ({ Parameter: { Value: "ami-arm" } }) }) as unknown as SSMClient,
    dns: async () => dns,
    connect: async (stateDir) => {
      connections.push(stateDir);
      return remote;
    },
    ping: async () => ({ online: 2, max: 20 }),
    publicIp: async () => "8.8.4.4",
    sleep: async () => {},
    log: (message) => void logs.push(message),
    signal: interrupt.signal,
  };
  const directory = join(home, "servers/survival");
  const addLocal = async (level = "local world") => {
    await saveConfig(join(directory, "mc.json"), CONFIG);
    await Bun.write(join(directory, "server.properties"), "motd=hi\nonline-mode=false\n");
    await Bun.write(join(directory, CONFIG.jar), "jar");
    await Bun.write(join(directory, "world/level.dat"), level);
  };
  const addState = async () => {
    await mkdir(join(home, "state/survival"), { recursive: true });
    await Bun.write(join(home, "state/survival/id_ed25519"), "key");
    await Bun.write(join(home, "state/survival/known_hosts"), "host");
  };
  const level = () => Bun.file(join(directory, "world/level.dat")).text();
  return { home, regions, remote, dns, logs, connections, interrupt, ctx, directory, addLocal, addState, level };
}

export const deletions = (region: FakeRegion): string[] =>
  region.names().filter((name) => /^(Terminate|Delete)/.test(name));
