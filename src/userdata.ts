import type { ServerConfig } from "./config.ts";
import { javaArgs } from "./java.ts";
import bootstrap from "./server/bootstrap.sh" with { type: "text" };
import ctl from "./server/ctl.sh" with { type: "text" };
import rcon from "./server/rcon.py" with { type: "text" };

const minecraftUnit = (config: ServerConfig): string => `[Unit]
Description=Minecraft server
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=3

[Service]
User=minecraft
WorkingDirectory=/srv/minecraft
ExecStart=/usr/bin/java ${javaArgs(config)} --nojline
Restart=on-failure
RestartSec=10
SuccessExitStatus=143
TimeoutStopSec=180
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/srv/minecraft

[Install]
WantedBy=multi-user.target
`;

const idleService = `[Unit]
Description=Stop this instance when nobody is playing

[Service]
Type=oneshot
ExecStart=/opt/mc/ctl idle
`;

const idleTimer = `[Unit]
Description=Check for players every minute

[Timer]
OnBootSec=60
OnUnitActiveSec=60
AccuracySec=5

[Install]
WantedBy=timers.target
`;

const sshd = "ClientAliveInterval 30\nClientAliveCountMax 4\n";

export function userData(config: ServerConfig): string {
  const file = (path: string, content: string, permissions = "0644") => ({ path, content, permissions });
  const document = {
    write_files: [
      file("/opt/mc/ctl", ctl, "0755"),
      file("/opt/mc/rcon", rcon, "0755"),
      file("/opt/mc/bootstrap", bootstrap, "0755"),
      file("/etc/systemd/system/minecraft.service", minecraftUnit(config)),
      file("/etc/systemd/system/mc-idle.service", idleService),
      file("/etc/systemd/system/mc-idle.timer", idleTimer),
      file("/etc/ssh/sshd_config.d/50-mc.conf", sshd, "0600"),
    ],
    runcmd: [["/opt/mc/bootstrap", String(config.java)]],
  };
  return `#cloud-config\n${JSON.stringify(document, null, 1)}\n`;
}
