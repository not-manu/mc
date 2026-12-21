#!/bin/bash
set -euo pipefail

tools=${MC_TOOLS:-/opt/mc}
server=${MC_SERVER:-/srv/minecraft}
snapshot=${MC_SNAPSHOT:-/srv/snapshot}
active=${MC_ACTIVE:-/run/mc-active}
uptime=${MC_UPTIME:-/proc/uptime}
idle_seconds=900
grace_seconds=1200

rcon() { "$tools/rcon" "$@"; }
running() { systemctl is-active --quiet minecraft; }
seconds_up() { cut -d. -f1 "$uptime"; }
mark_active() { seconds_up >"$active"; }

wait_ready() {
  for _ in $(seq 150); do
    if rcon minecraft:list >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "Minecraft did not become ready" >&2
  journalctl -u minecraft -n 40 --no-pager >&2
  return 1
}

save_on() {
  for _ in 1 2 3 4 5; do
    if rcon minecraft:save-on; then return 0; fi
    sleep 1
  done
  echo "could not turn automatic saving back on" >&2
  return 1
}

take_snapshot() {
  rm -rf "$snapshot"
  if running; then
    trap 'save_on >&2 || exit 1' EXIT
    trap 'exit 1' HUP INT TERM PIPE
    rcon minecraft:save-off | grep -Eq 'now disabled|already turned off'
    rcon minecraft:save-all flush | grep -q 'Saved the game'
  fi
  cp -a --reflink=auto "$server" "$snapshot"
}

stop_server() {
  local was_running=
  if running; then was_running=1; fi
  systemctl stop minecraft
  if [[ $was_running && $(systemctl show -p Result --value minecraft) != success ]]; then
    echo "Minecraft did not stop cleanly" >&2
    return 1
  fi
}

check_idle() {
  local online
  online=$(rcon minecraft:list 2>/dev/null | sed -nE 's/^There are ([0-9]+) .*/\1/p' || true)
  if [[ ! -e $active ]] || ((${online:-0} > 0)) || pgrep -x rsync >/dev/null; then mark_active; fi
  local up
  up=$(seconds_up)
  if ((up >= grace_seconds && up - $(<"$active") >= idle_seconds)); then
    echo "no players for $((idle_seconds / 60)) minutes, stopping this instance"
    systemctl poweroff
  fi
}

if [[ ${1:-} != idle ]]; then mark_active; fi

case "${1:-}" in
start)
  chown -R minecraft:minecraft "$server"
  systemctl start minecraft
  wait_ready
  ;;
ready) wait_ready ;;
stop) stop_server ;;
snapshot) take_snapshot ;;
manifest)
  cd "$snapshot"
  find . -type f -print0 | xargs -0 sha256sum -z
  ;;
clean) rm -rf "$snapshot" ;;
idle) check_idle ;;
*)
  echo "usage: ctl start|ready|stop|snapshot|manifest|clean|idle" >&2
  exit 2
  ;;
esac
