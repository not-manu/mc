import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { deploy } from "../src/commands/deploy.ts";
import { readProperties } from "../src/properties.ts";
import { createWorld, HOST_KEY } from "./fakes.ts";

const RECORD = "survival.mc.example.com";

async function freshWorld() {
  const world = await createWorld();
  await world.addLocal();
  return world;
}

const expectNothingLeft = (world: Awaited<ReturnType<typeof createWorld>>) => {
  const { instances, groups, keys } = world.regions.canada;
  expect([...instances.values()].filter((instance) => instance.state !== "terminated")).toEqual([]);
  expect([groups.size, keys.size, world.dns.records.size]).toEqual([0, 0, 0]);
};

describe("first deploy", () => {
  test("creates one safe, tagged instance", async () => {
    const world = await freshWorld();
    await deploy(world.ctx, "survival", {});
    const region = world.regions.canada;
    const run = region.input("RunInstances");

    expect(run).toMatchObject({
      ImageId: "ami-arm",
      InstanceType: "m8g.large",
      MinCount: 1,
      MaxCount: 1,
      InstanceInitiatedShutdownBehavior: "stop",
      Monitoring: { Enabled: false },
      MetadataOptions: { HttpTokens: "required" },
      NetworkInterfaces: [{ SubnetId: "subnet-b", AssociatePublicIpAddress: true, DeleteOnTermination: true }],
      BlockDeviceMappings: [
        { DeviceName: "/dev/xvda", Ebs: { VolumeSize: 30, VolumeType: "gp3", Encrypted: true, DeleteOnTermination: true } },
      ],
    });
    expect(Buffer.from(run.UserData, "base64").length).toBeLessThan(16_384);

    const created = ["CreateSecurityGroup", "AuthorizeSecurityGroupIngress", "ImportKeyPair", "RunInstances"];
    const specs = created.flatMap((name) => region.input(name).TagSpecifications);
    expect(specs.map((spec) => spec.ResourceType)).toEqual([
      "security-group",
      "security-group-rule",
      "key-pair",
      "instance",
      "volume",
      "network-interface",
    ]);
    for (const { Tags } of specs) {
      expect(Tags).toContainEqual({ Key: "managed-by", Value: "mc" });
      expect(Tags).toContainEqual({ Key: "mc-name", Value: "survival" });
    }

    const rules = region.input("AuthorizeSecurityGroupIngress").IpPermissions;
    expect(rules.map((rule: any) => [rule.IpProtocol, rule.FromPort, rule.ToPort, rule.IpRanges[0].CidrIp])).toEqual([
      ["tcp", 25565, 25565, "0.0.0.0/0"],
      ["tcp", 22, 22, "8.8.4.4/32"],
    ]);
    expect(world.dns.records.get(RECORD)).toBe("3.3.3.3");
    expect(await Bun.file(join(world.home, "state/survival/known_hosts")).text()).toBe(`mc-survival ${HOST_KEY}\n`);
    expect(world.remote.uploads).toEqual([world.directory]);
    expect(world.remote.commands.at(-1)).toBe("sudo /opt/mc/ctl start");
  });

  test("only ever calls the free or intended EC2 actions", async () => {
    const world = await freshWorld();
    await deploy(world.ctx, "survival", {});
    const mutating = world.regions.canada.names().filter((name) => !/^(Describe|Get)/.test(name));
    expect(mutating).toEqual(["CreateSecurityGroup", "AuthorizeSecurityGroupIngress", "ImportKeyPair", "RunInstances"]);
  });

  test("forces the safe server.properties", async () => {
    const world = await freshWorld();
    await deploy(world.ctx, "survival", {});
    const properties = readProperties(await Bun.file(join(world.directory, "server.properties")).text());
    expect(properties).toMatchObject({
      motd: "hi",
      "online-mode": "true",
      "enforce-secure-profile": "false",
      "white-list": "true",
      "enforce-whitelist": "true",
      "rcon.ip": "127.0.0.1",
    });
    expect(properties["rcon.password"]).toMatch(/^[0-9a-f]{48}$/);
  });

  test("uses the requested region and size", async () => {
    const world = await freshWorld();
    await deploy(world.ctx, "survival", { region: "india", size: "big" });
    expect(world.regions.india.input("RunInstances").InstanceType).toBe("m8g.2xlarge");
    expect(await Bun.file(join(world.directory, "mc.json")).json()).toMatchObject({ region: "india", size: "big", heap: 24 });
  });
});

describe("partial deploy cleanup", () => {
  test.each(["AuthorizeSecurityGroupIngress", "ImportKeyPair", "RunInstances", "GetConsoleOutput"])(
    "removes everything when %s fails",
    async (step) => {
      const world = await freshWorld();
      world.regions.canada.failOn.set(step, new Error(`${step} broke`));
      expect(deploy(world.ctx, "survival", {})).rejects.toThrow(/everything it created was removed: \w+ broke/);
      await deploy(world.ctx, "survival", {}).catch(() => {});
      expectNothingLeft(world);
      expect(await readdir(join(world.home, "state")).catch(() => [])).not.toContain("survival");
      expect(await world.level()).toBe("local world");
    },
  );

  test.each(["bootstrapped", "upload", "ctl start"])("removes everything when the %s step fails", async (step) => {
    const world = await freshWorld();
    world.remote.failOn = step;
    const error = await deploy(world.ctx, "survival", {}).catch((error: Error) => error);
    expect(String(error)).toContain("everything it created was removed");
    expectNothingLeft(world);
  });

  test("removes everything when DNS fails", async () => {
    const world = await freshWorld();
    world.dns.failOn = "set";
    await deploy(world.ctx, "survival", {}).catch(() => {});
    expectNothingLeft(world);
  });

  test("removes everything when interrupted with Ctrl-C", async () => {
    const world = await freshWorld();
    world.remote.upload = async () => world.interrupt.abort(new Error("interrupted"));
    world.remote.run = async (command) => {
      if (command.endsWith("start")) world.ctx.signal.throwIfAborted();
      return "";
    };
    const error = await deploy(world.ctx, "survival", {}).catch((error: Error) => error);
    expect(String(error)).toContain("interrupted");
    expectNothingLeft(world);
  });

  test("finds an instance whose launch reply was lost", async () => {
    const world = await freshWorld();
    const region = world.regions.canada;
    const send = region.send;
    region.send = async (command) => {
      const reply = await send(command);
      if (command.constructor.name === "RunInstancesCommand") throw new Error("socket closed");
      return reply;
    };
    await deploy(world.ctx, "survival", {}).catch(() => {});
    expect(region.instances.size).toBe(1);
    expectNothingLeft(world);
  });

  test("says so loudly when cleanup fails too", async () => {
    const world = await freshWorld();
    world.remote.failOn = "upload";
    world.regions.canada.failOn.set("TerminateInstances", new Error("no permission"));
    const error = await deploy(world.ctx, "survival", {}).catch((error: Error) => error);
    expect(String(error)).toContain("CLEANUP ALSO FAILED");
    expect(String(error)).toContain("no permission");
    expect(String(error)).toMatch(/canada {2}instance {2}i-canada-1/);
    expect(await Bun.file(join(world.home, "state/survival/id_ed25519")).exists()).toBe(true);
  });

  test("never touches a server another deploy created first", async () => {
    const world = await freshWorld();
    const region = world.regions.canada;
    const send = region.send;
    region.send = async (command) => {
      if (command.constructor.name === "CreateSecurityGroupCommand") region.addServer("survival");
      return send(command);
    };
    await deploy(world.ctx, "survival", {}).catch(() => {});
    expect([...region.instances.values()].map((instance) => instance.state)).toEqual(["running"]);
    expect(region.groups.size).toBe(1);
  });
});

describe("existing servers", () => {
  test("refuses a second deploy of the same name in any region", async () => {
    const world = await freshWorld();
    world.regions.frankfurt.addServer("survival");
    expect(deploy(world.ctx, "survival", {})).rejects.toThrow("refusing a second deploy");
    expect(world.regions.canada.names()).not.toContain("RunInstances");
  });

  test("starts a stopped server, updates DNS and moves the SSH rule to the new IP", async () => {
    const world = await freshWorld();
    await world.addState();
    world.regions.ireland.addServer("survival", "stopped");
    world.dns.records.set(RECORD, "3.3.3.3");
    await deploy(world.ctx, "survival", {});
    expect(world.dns.records.get(RECORD)).toBe("4.4.4.4");
    const rules = world.regions.ireland.groups.get("sg-survival")!.permissions;
    expect(rules.map((rule) => rule.IpRanges[0].CidrIp)).toEqual(["8.8.4.4/32"]);
    expect(world.regions.canada.names()).not.toContain("RunInstances");
    expect(world.remote.uploads).toEqual([]);
  });

  test("stops a resumed server again if it cannot come up, and deletes nothing", async () => {
    const world = await freshWorld();
    await world.addState();
    const id = world.regions.canada.addServer("survival", "stopped");
    world.remote.failOn = "ready";
    expect(deploy(world.ctx, "survival", {})).rejects.toThrow("ready broke");
    await Bun.sleep(5);
    expect(world.regions.canada.instances.get(id)!.state).toBe("stopped");
  });

  test("stops before creating anything when there is no Cloudflare token", async () => {
    const world = await freshWorld();
    world.ctx.dns = async () => {
      throw new Error("no Cloudflare token");
    };
    expect(deploy(world.ctx, "survival", {})).rejects.toThrow("no Cloudflare token");
    expect(world.regions.canada.calls).toEqual([]);
  });
});
