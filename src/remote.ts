import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "./exec.ts";

export type Remote = {
  run(command: string): Promise<string>;
  open(command: string): Bun.Subprocess<"pipe", "pipe", "ignore">;
  upload(localDir: string, remoteDir: string): Promise<void>;
  download(remoteDir: string, localDir: string, similarDir?: string): Promise<void>;
};

const alias = (name: string): string => `mc-${name}`;
const keyFile = (stateDir: string): string => join(stateDir, "id_ed25519");
const knownHosts = (stateDir: string): string => join(stateDir, "known_hosts");

const sshConfigFile = (stateDir: string): string => join(stateDir, "ssh_config");

export async function createKey(stateDir: string, name: string): Promise<string> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await exec(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", alias(name), "-f", keyFile(stateDir)]);
  await chmod(keyFile(stateDir), 0o600);
  return Bun.file(`${keyFile(stateDir)}.pub`).text();
}

export async function assertKey(stateDir: string, name: string): Promise<void> {
  for (const path of [keyFile(stateDir), knownHosts(stateDir)]) {
    if (!(await Bun.file(path).exists())) {
      throw new Error(`cannot reach ${name}: ${path} is missing, so this Mac has no way to log in to it`);
    }
  }
}

export function hostKeyFrom(console: string): string | undefined {
  return console.match(/ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(?![A-Za-z0-9+/=])/)?.[0];
}

export async function pinHostKey(stateDir: string, name: string, hostKey: string): Promise<void> {
  await Bun.write(knownHosts(stateDir), `${alias(name)} ${hostKey}\n`);
}

export async function connect(
  stateDir: string,
  name: string,
  host: { ip: string; port?: number; user?: string },
  signal?: AbortSignal,
): Promise<Remote> {
  const config = sshConfigFile(stateDir);
  await Bun.write(
    config,
    `Host ${alias(name)}
  HostName ${host.ip}
  Port ${host.port ?? 22}
  User ${host.user ?? "ec2-user"}
  IdentityFile "${keyFile(stateDir)}"
  IdentitiesOnly yes
  IdentityAgent none
  UserKnownHostsFile "${knownHosts(stateDir)}"
  GlobalKnownHostsFile /dev/null
  HostKeyAlias ${alias(name)}
  HostKeyAlgorithms ssh-ed25519
  StrictHostKeyChecking yes
  UpdateHostKeys no
  BatchMode yes
  LogLevel ERROR
  ConnectTimeout 10
  ServerAliveInterval 15
  ServerAliveCountMax 4
`,
  );
  const rsync = async (from: string, to: string, ...options: string[]): Promise<void> => {
    const shell = `/usr/bin/ssh -F ${config}`;
    await exec(["/usr/bin/rsync", "-rlptc", ...options, "-e", shell, "--rsync-path=sudo rsync", from, to], signal);
  };
  const ssh = (command: string): string[] => ["/usr/bin/ssh", "-F", config, alias(name), command];
  return {
    run: (command) => exec(ssh(command), signal),
    open: (command) => Bun.spawn(ssh(command), { stdin: "pipe", stdout: "pipe", stderr: "ignore", signal }),
    upload: (localDir, remoteDir) => rsync(`${localDir}/`, `${alias(name)}:${remoteDir}/`, "--delete"),
    download: (remoteDir, localDir, similarDir) =>
      rsync(`${alias(name)}:${remoteDir}/`, `${localDir}/`, ...(similarDir ? [`--copy-dest=${similarDir}`] : [])),
  };
}
