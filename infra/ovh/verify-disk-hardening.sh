#!/bin/bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MARKER=/var/lib/mailforge-disk-guard/pre-reboot-boot-id
MODE=verify

case "${1:-}" in
  "") ;;
  --prepare-reboot-check) MODE=prepare ;;
  --verify-after-reboot) MODE=after ;;
  -h|--help)
    echo "Usage: sudo $0 [--prepare-reboot-check|--verify-after-reboot]"
    exit 0
    ;;
  *) exit 2 ;;
esac

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

if [ "$MODE" = prepare ]; then
  install -d -m 0755 "$(dirname "$MARKER")"
  cat /proc/sys/kernel/random/boot_id >"$MARKER"
  echo "reboot marker written"
  exit 0
fi

if [ "$MODE" = after ]; then
  [ -s "$MARKER" ] || { echo "missing pre-reboot marker" >&2; exit 1; }
  before=$(cat "$MARKER")
  after=$(cat /proc/sys/kernel/random/boot_id)
  [ "$before" != "$after" ] || { echo "boot ID did not change" >&2; exit 1; }
  rm -f "$MARKER"
  echo "reboot confirmed: $before -> $after"
fi

mountpoint -q /var/lib/postgresql
root_source=$(findmnt -no SOURCE /)
pg_source=$(findmnt -no SOURCE /var/lib/postgresql)
[ "$root_source" != "$pg_source" ]
findmnt /var/lib/postgresql
df -hT / /var/lib/postgresql

systemctl is-enabled postgresql.service pm2-ubuntu.service mailforge-disk-guard.timer
systemctl is-active postgresql.service pm2-ubuntu.service mailforge-disk-guard.timer
systemctl cat postgresql.service | grep -F 'RequiresMountsFor=/var/lib/postgresql'
systemctl cat postgresql.service | grep -F 'ConditionPathIsMountPoint=/var/lib/postgresql'
systemctl cat pm2-ubuntu.service | grep -F 'ConditionPathIsMountPoint=/var/lib/postgresql'
sudo -u postgres pg_isready

node - /home/ubuntu/.pm2/dump.pm2 <<'NODE'
const fs = require("fs");
const names = new Set(JSON.parse(fs.readFileSync(process.argv[2])).map((p) => p.name));
for (const required of ["mailforge", "brain"]) {
  if (!names.has(required)) throw new Error(`PM2 dump missing ${required}`);
}
console.log(`saved PM2 apps: ${[...names].join(",")}`);
NODE

complete_snapshot=$(find /home/ubuntu/.pm2 -maxdepth 1 \
  -name 'dump.complete-*.pm2' -printf '%T@ %p\n' | sort -nr | head -1 | cut -d' ' -f2-)
[ -n "$complete_snapshot" ] || { echo "missing complete PM2 snapshot" >&2; exit 1; }
[ "$(stat -c %a "$complete_snapshot")" = 400 ] || {
  echo "complete PM2 snapshot must have mode 0400" >&2
  exit 1
}
lsattr "$complete_snapshot" | grep -q -- 'i'
node - "$complete_snapshot" <<'NODE'
const fs = require("fs");
const names = new Set(JSON.parse(fs.readFileSync(process.argv[2])).map((p) => p.name));
for (const required of ["mailforge", "brain"]) {
  if (!names.has(required)) throw new Error(`complete snapshot missing ${required}`);
}
console.log(`protected PM2 snapshot: ${process.argv[2]}`);
NODE

sudo -u ubuntu -H env PM2_HOME=/home/ubuntu/.pm2 pm2 jlist | node -e '
let data = "";
process.stdin.on("data", (chunk) => data += chunk).on("end", () => {
  const online = new Map(JSON.parse(data).map((p) => [p.name, p.pm2_env.status]));
  for (const required of ["mailforge", "brain"]) {
    if (online.get(required) !== "online") throw new Error(`${required} is not online`);
  }
  console.log("live PM2 apps online");
});
'

ss -ltnp | grep -E ':(5000|5001|5432)\b'
for port in 5000 5001; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "http://127.0.0.1:${port}/")
  [ "$code" -ge 200 ] && [ "$code" -lt 500 ]
  echo "port $port HTTP $code"
done

DISK_GUARD_TEST_MODE=1 DISK_USAGE_PERCENT_OVERRIDE=86 \
  "$SCRIPT_DIR/mailforge-disk-guard"
"$SCRIPT_DIR/mailforge-disk-guard"
grep -F 'OVH_DISK_warning: mount=/ usage=86%' /var/log/mailforge-disk-guard.log | tail -1
grep -F 'OVH_DISK_warning: mount=/var/lib/postgresql usage=86%' \
  /var/log/mailforge-disk-guard.log | tail -1

if ! logrotate_check=$(logrotate -d /etc/logrotate.d/mailforge-disk-guard 2>&1); then
  printf '%s\n' "$logrotate_check" >&2
  exit 1
fi
echo "disk alarm logrotate configuration valid"

echo "OVH disk hardening verification complete"