import {
  AuthorizeSecurityGroupIngressCommand,
  CreateSecurityGroupCommand,
  DeleteKeyPairCommand,
  DeleteSecurityGroupCommand,
  DescribeInstancesCommand,
  DescribeInstanceTypeOfferingsCommand,
  DescribeKeyPairsCommand,
  DescribeNetworkInterfacesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  DescribeVolumesCommand,
  GetConsoleOutputCommand,
  ImportKeyPairCommand,
  type Instance,
  type InstanceStateName,
  type ResourceType,
  RevokeSecurityGroupIngressCommand,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  type Tag,
  TerminateInstancesCommand,
} from "@aws-sdk/client-ec2";
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { ALL_REGIONS, type Region, type ServerConfig, SIZES } from "./config.ts";
import type { Context } from "./context.ts";
import { DISK_GB } from "./pricing.ts";
import { hostKeyFrom } from "./remote.ts";
import { userData } from "./userdata.ts";

const AMI = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64";
const NAME_TAG = "mc-name";
const DEPLOY_TAG = "mc-deploy";

export type Server = {
  id: string;
  name: string;
  region: Region;
  state: InstanceStateName;
  type: string;
  reason?: string;
  ip?: string;
  groupId?: string;
  launchedAt: Date;
  createdAt: Date;
};

export type Resource = { id: string; type: string; name: string; region: Region };
export type TagMatch = { key: typeof NAME_TAG | typeof DEPLOY_TAG; value: string };

export const byName = (value: string): TagMatch => ({ key: NAME_TAG, value });
export const byDeploy = (value: string): TagMatch => ({ key: DEPLOY_TAG, value });

const tagsFor = (name: string, deployId: string): Tag[] => [
  { Key: "Name", Value: `mc-${name}` },
  { Key: "managed-by", Value: "mc" },
  { Key: NAME_TAG, Value: name },
  { Key: DEPLOY_TAG, Value: deployId },
];

const nameFrom = (tags: Tag[] = []): string => tags.find((tag) => tag.Key === NAME_TAG)?.Value ?? "?";

const filtersFor = (match?: TagMatch) => [
  { Name: "tag:managed-by", Values: ["mc"] },
  ...(match ? [{ Name: `tag:${match.key}`, Values: [match.value] }] : []),
];

export async function poll<T>(
  ctx: Context,
  what: string,
  { every, limit }: { every: number; limit: number },
  attempt: () => Promise<T | undefined>,
): Promise<T> {
  for (let waited = 0; ; waited += every) {
    ctx.signal.throwIfAborted();
    const result = await attempt();
    if (result !== undefined) return result;
    if (waited >= limit) throw new Error(`timed out after ${limit}s waiting for ${what}`);
    await ctx.sleep(every * 1000);
  }
}

function toServer(instance: Instance, region: Region): Server {
  const launchedAt = instance.LaunchTime ?? new Date();
  return {
    id: instance.InstanceId!,
    name: nameFrom(instance.Tags),
    region,
    state: instance.State!.Name!,
    type: instance.InstanceType!,
    reason: instance.StateReason?.Message,
    ip: instance.PublicIpAddress,
    groupId: instance.SecurityGroups?.[0]?.GroupId,
    launchedAt,
    createdAt: instance.BlockDeviceMappings?.[0]?.Ebs?.AttachTime ?? launchedAt,
  };
}

async function describeServers(ctx: Context, region: Region, input: object): Promise<Server[]> {
  const { Reservations = [] } = await ctx.ec2(region).send(new DescribeInstancesCommand(input));
  return Reservations.flatMap((reservation) => reservation.Instances ?? [])
    .map((instance) => toServer(instance, region));
}

export async function listServers(
  ctx: Context,
  match?: TagMatch,
  regions: readonly Region[] = ALL_REGIONS,
): Promise<Server[]> {
  const found = await Promise.all(
    regions.map((region) => describeServers(ctx, region, { Filters: filtersFor(match) })),
  );
  return found.flat().filter((server) => server.state !== "terminated");
}

export async function findServer(ctx: Context, name: string): Promise<Server | undefined> {
  const servers = await listServers(ctx, byName(name));
  if (servers.length > 1) {
    const where = servers.map((server) => `${server.id} in ${server.region}`).join(", ");
    throw new Error(`found ${servers.length} instances named ${name} (${where}): sort this out in the AWS console first`);
  }
  return servers[0];
}

export async function listResources(
  ctx: Context,
  match?: TagMatch,
  regions: readonly Region[] = ALL_REGIONS,
): Promise<Resource[]> {
  const servers = await listServers(ctx, match, regions);
  const others = await Promise.all(
    regions.map(async (region) => {
      const client = ctx.ec2(region);
      const input = { Filters: filtersFor(match) };
      const [{ Volumes = [] }, { NetworkInterfaces = [] }, { SecurityGroups = [] }, { KeyPairs = [] }] = await Promise.all([
        client.send(new DescribeVolumesCommand(input)),
        client.send(new DescribeNetworkInterfacesCommand(input)),
        client.send(new DescribeSecurityGroupsCommand(input)),
        client.send(new DescribeKeyPairsCommand(input)),
      ]);
      const resource = (type: string, id: string, tags?: Tag[]): Resource => ({ id, type, name: nameFrom(tags), region });
      return [
        ...Volumes.map((volume) => resource("volume", volume.VolumeId!, volume.Tags)),
        ...NetworkInterfaces.map((card) => resource("network-interface", card.NetworkInterfaceId!, card.TagSet)),
        ...SecurityGroups.map((group) => resource("security-group", group.GroupId!, group.Tags)),
        ...KeyPairs.map((pair) => resource("key-pair", pair.KeyPairId!, pair.Tags)),
      ];
    }),
  );
  return [...servers.map(({ id, name, region }) => ({ id, type: "instance", name, region })), ...others.flat()];
}

const isMissing = (error: unknown): boolean => error instanceof Error && error.name === "InvalidInstanceID.NotFound";

export async function waitForState(
  ctx: Context,
  region: Region,
  id: string,
  target: "running" | "stopped" | "terminated",
): Promise<Server | undefined> {
  const { server } = await poll(ctx, `${id} to be ${target}`, { every: 5, limit: 600 }, async () => {
    const [server] = await describeServers(ctx, region, { InstanceIds: [id] }).catch((error) => {
      if (isMissing(error)) return [];
      throw error;
    });
    if (target === "terminated") return !server || server.state === target ? { server } : undefined;
    if (server?.state === "shutting-down" || server?.state === "terminated") {
      throw new Error(`${id} is ${server.state} instead of ${target}: ${server.reason ?? "no reason given"}`);
    }
    return server?.state === target && (target !== "running" || server.ip) ? { server } : undefined;
  });
  return server;
}

export async function startServer(ctx: Context, server: Server): Promise<void> {
  await ctx.ec2(server.region).send(new StartInstancesCommand({ InstanceIds: [server.id] }));
}

export async function stopServer(ctx: Context, server: Server): Promise<void> {
  await ctx.ec2(server.region).send(new StopInstancesCommand({ InstanceIds: [server.id] }));
}

async function pickSubnet(ctx: Context, region: Region, type: string): Promise<{ subnet: string; vpc: string }> {
  const client = ctx.ec2(region);
  const [{ InstanceTypeOfferings = [] }, { Subnets = [] }] = await Promise.all([
    client.send(
      new DescribeInstanceTypeOfferingsCommand({
        LocationType: "availability-zone",
        Filters: [{ Name: "instance-type", Values: [type] }],
      }),
    ),
    client.send(new DescribeSubnetsCommand({ Filters: [{ Name: "default-for-az", Values: ["true"] }] })),
  ]);
  const zones = new Set(InstanceTypeOfferings.map((offering) => offering.Location));
  const match = Subnets.find((subnet) => zones.has(subnet.AvailabilityZone));
  if (!match) throw new Error(`no default subnet in ${region} offers ${type}`);
  return { subnet: match.SubnetId!, vpc: match.VpcId! };
}

const sshRule = (cidr: string) => ({
  IpProtocol: "tcp",
  FromPort: 22,
  ToPort: 22,
  IpRanges: [{ CidrIp: cidr, Description: "ssh from the owner" }],
});

const gameRule = {
  IpProtocol: "tcp",
  FromPort: 25565,
  ToPort: 25565,
  IpRanges: [{ CidrIp: "0.0.0.0/0", Description: "minecraft" }],
};

export async function createServer(
  ctx: Context,
  config: ServerConfig,
  publicKey: string,
  deployId: string,
): Promise<string> {
  const client = ctx.ec2(config.region);
  const type = SIZES[config.size].type;
  const tags = tagsFor(config.name, deployId);
  const tagged = (...types: ResourceType[]) => types.map((ResourceType) => ({ ResourceType, Tags: tags }));

  const [cidr, { subnet, vpc }, image] = await Promise.all([
    ctx.publicIp().then((ip) => `${ip}/32`),
    pickSubnet(ctx, config.region, type),
    ctx.ssm(config.region).send(new GetParameterCommand({ Name: AMI })),
  ]);
  ctx.signal.throwIfAborted();

  const { GroupId } = await client.send(
    new CreateSecurityGroupCommand({
      GroupName: `mc-${config.name}`,
      Description: `Minecraft server ${config.name}`,
      VpcId: vpc,
      TagSpecifications: tagged("security-group"),
    }),
  );
  await client.send(
    new AuthorizeSecurityGroupIngressCommand({
      GroupId,
      IpPermissions: [gameRule, sshRule(cidr)],
      TagSpecifications: tagged("security-group-rule"),
    }),
  );
  await client.send(
    new ImportKeyPairCommand({
      KeyName: `mc-${config.name}`,
      PublicKeyMaterial: Buffer.from(publicKey),
      TagSpecifications: tagged("key-pair"),
    }),
  );
  ctx.signal.throwIfAborted();

  const { Instances } = await client.send(
    new RunInstancesCommand({
      ClientToken: deployId,
      ImageId: image.Parameter!.Value!,
      InstanceType: type,
      KeyName: `mc-${config.name}`,
      MinCount: 1,
      MaxCount: 1,
      InstanceInitiatedShutdownBehavior: "stop",
      Monitoring: { Enabled: false },
      MetadataOptions: { HttpTokens: "required", HttpEndpoint: "enabled", HttpPutResponseHopLimit: 1 },
      NetworkInterfaces: [
        {
          DeviceIndex: 0,
          SubnetId: subnet,
          Groups: [GroupId!],
          AssociatePublicIpAddress: true,
          DeleteOnTermination: true,
        },
      ],
      BlockDeviceMappings: [
        {
          DeviceName: "/dev/xvda",
          Ebs: { VolumeSize: DISK_GB, VolumeType: "gp3", Encrypted: true, DeleteOnTermination: true },
        },
      ],
      UserData: Buffer.from(userData(config)).toString("base64"),
      TagSpecifications: tagged("instance", "volume", "network-interface"),
    }),
  );
  return Instances![0]!.InstanceId!;
}

export async function readHostKey(ctx: Context, server: Server): Promise<string> {
  return poll(ctx, "the server's SSH host key", { every: 10, limit: 600 }, async () => {
    const { Output = "" } = await ctx
      .ec2(server.region)
      .send(new GetConsoleOutputCommand({ InstanceId: server.id, Latest: true }));
    return hostKeyFrom(Buffer.from(Output, "base64").toString());
  });
}

export async function allowSshFromHere(ctx: Context, server: Server): Promise<void> {
  const client = ctx.ec2(server.region);
  const cidr = `${await ctx.publicIp()}/32`;
  const { SecurityGroups } = await client.send(new DescribeSecurityGroupsCommand({ GroupIds: [server.groupId!] }));
  const { GroupId, Tags = [], IpPermissions = [] } = SecurityGroups![0]!;
  const allowed = IpPermissions.filter((rule) => rule.FromPort === 22).flatMap((rule) =>
    (rule.IpRanges ?? []).map((range) => range.CidrIp!),
  );
  if (!allowed.includes(cidr)) {
    const deployId = Tags.find((tag) => tag.Key === DEPLOY_TAG)?.Value ?? "";
    await client.send(
      new AuthorizeSecurityGroupIngressCommand({
        GroupId,
        IpPermissions: [sshRule(cidr)],
        TagSpecifications: [{ ResourceType: "security-group-rule", Tags: tagsFor(server.name, deployId) }],
      }),
    );
  }
  const stale = allowed.filter((range) => range !== cidr);
  if (stale.length) {
    await client.send(
      new RevokeSecurityGroupIngressCommand({
        GroupId,
        IpPermissions: [{ IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: stale.map((CidrIp) => ({ CidrIp })) }],
      }),
    );
  }
}

export async function destroyResources(
  ctx: Context,
  region: Region,
  match: TagMatch,
  instanceIds: string[],
): Promise<void> {
  const client = ctx.ec2(region);
  if (instanceIds.length) {
    await poll(ctx, "instances to accept termination", { every: 5, limit: 60 }, async () => {
      try {
        await client.send(new TerminateInstancesCommand({ InstanceIds: instanceIds }));
        return true;
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    });
    await Promise.all(instanceIds.map((id) => waitForState(ctx, region, id, "terminated")));
  }
  const { SecurityGroups = [] } = await client.send(new DescribeSecurityGroupsCommand({ Filters: filtersFor(match) }));
  for (const { GroupId } of SecurityGroups) {
    await poll(ctx, `security group ${GroupId} to be free`, { every: 5, limit: 120 }, async () => {
      try {
        await client.send(new DeleteSecurityGroupCommand({ GroupId }));
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "DependencyViolation") return undefined;
        throw error;
      }
    });
  }
  const { KeyPairs = [] } = await client.send(new DescribeKeyPairsCommand({ Filters: filtersFor(match) }));
  for (const { KeyPairId } of KeyPairs) await client.send(new DeleteKeyPairCommand({ KeyPairId }));
}

export async function sweep(ctx: Context, match: TagMatch, regions?: readonly Region[]): Promise<Resource[]> {
  let left: Resource[] = [];
  await poll(ctx, "AWS to forget deleted resources", { every: 10, limit: 60 }, async () => {
    left = await listResources(ctx, match, regions);
    return left.length ? undefined : true;
  }).catch((error) => {
    if (!left.length) throw error;
  });
  return left;
}

export const describeResources = (resources: Resource[]): string =>
  resources.map((resource) => `  ${resource.region}  ${resource.type}  ${resource.id}`).join("\n");
