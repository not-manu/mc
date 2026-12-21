#!/bin/bash
set -euxo pipefail

systemctl daemon-reload
systemctl enable --now mc-idle.timer
echo "mc host key: $(cat /etc/ssh/ssh_host_ed25519_key.pub)" >/dev/console
systemctl reload sshd
useradd --system --home-dir /srv/minecraft --create-home --shell /sbin/nologin minecraft
dnf install -y "java-$1-amazon-corretto-headless" rsync
systemctl enable minecraft
touch /opt/mc/bootstrapped
