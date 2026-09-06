#!/bin/bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PG_MOUNT=/var/lib/postgresql
PM2_HOME=/home/ubuntu/.pm2
restart_services=false
stamp=$(date -u +%Y%m%dT%H%M%SZ)

usage() {
  cat <<'EOF'
Usage: sudo ./infra/ovh/install-disk-hardening.sh [--restart-services]

Installs the checked-in disk guard, PostgreSQL mount requirement, PM2 unit,
and log rotation. The PostgreSQL data volume must already be mounted.
EOF
}

while (($#)); do
  case "$1" in
    --restart-services) restart_services=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
mountpoint -q "$PG_MOUNT" || {
  echo "$PG_MOUNT must be a mounted filesystem; refusing empty-directory fallback" >&2
  exit 1
}

root_source=$(findmnt -no SOURCE /)
pg_source=$(findmnt -no SOURCE "$PG_MOUNT")
[ "$root_source" != "$pg_source" ] || {
  echo "PostgreSQL must be on a filesystem separate from root" >&2
  exit 1
}

node - "$PM2_HOME/dump.pm2" <<'NODE'
const fs = require("fs");
const file = process.argv[2];
const names = new Set(JSON.parse(fs.readFileSync(file)).map((p) => p.name));
for (const required of ["mailforge", "brain"]) {
  if (!names.has(required)) throw new Error(`PM2 dump missing ${required}`);
}
console.log(`validated PM2 dump: ${[...names].join(",")}`);
NODE

snapshot="$PM2_HOME/dump.complete-${stamp}.pm2"
install -o ubuntu -g ubuntu -m 0400 "$PM2_HOME/dump.pm2" "$snapshot"
chattr +i "$snapshot" 2>/dev/null || true
echo "protected complete PM2 snapshot: $snapshot"

uuid=$(blkid -s UUID -o value "$pg_source")
[ -n "$uuid" ] || { echo "could not read UUID for $pg_source" >&2; exit 1; }

backup_dir="/var/backups/mailforge-disk-hardening/$stamp"
install -d -m 0700 "$backup_dir"
cp -a /etc/fstab "$backup_dir/fstab"
for file in \
  /etc/systemd/system/pm2-ubuntu.service \
  /etc/systemd/system/postgresql.service.d/data-volume.conf \
  /etc/systemd/system/mailforge-disk-guard.service \
  /etc/systemd/system/mailforge-disk-guard.timer \
  /etc/logrotate.d/mailforge-disk-guard \
  /usr/local/sbin/mailforge-disk-guard; do
  if [ -e "$file" ]; then
    target="$backup_dir$file"
    install -d -m 0700 "$(dirname "$target")"
    cp -a "$file" "$target"
  fi
done

awk '$2 != "/var/lib/postgresql" { print }' /etc/fstab > /etc/fstab.task32
printf 'UUID=%s /var/lib/postgresql ext4 defaults 0 2\n' "$uuid" >>/etc/fstab.task32
install -m 0644 /etc/fstab.task32 /etc/fstab
rm -f /etc/fstab.task32
mount -a
mountpoint -q "$PG_MOUNT"

install -m 0755 "$SCRIPT_DIR/mailforge-disk-guard" /usr/local/sbin/mailforge-disk-guard
install -m 0644 "$SCRIPT_DIR/mailforge-disk-guard.service" /etc/systemd/system/mailforge-disk-guard.service
install -m 0644 "$SCRIPT_DIR/mailforge-disk-guard.timer" /etc/systemd/system/mailforge-disk-guard.timer
install -m 0644 "$SCRIPT_DIR/mailforge-disk-guard.logrotate" /etc/logrotate.d/mailforge-disk-guard
install -m 0644 "$SCRIPT_DIR/pm2-ubuntu.service" /etc/systemd/system/pm2-ubuntu.service
install -d -m 0755 /etc/systemd/system/postgresql.service.d
install -m 0644 "$SCRIPT_DIR/postgresql-data-volume.conf" \
  /etc/systemd/system/postgresql.service.d/data-volume.conf

systemctl daemon-reload
systemctl enable postgresql.service pm2-ubuntu.service mailforge-disk-guard.timer
systemctl enable --now mailforge-disk-guard.timer
systemctl start mailforge-disk-guard.service

if $restart_services; then
  systemctl stop pm2-ubuntu.service
  systemctl restart postgresql.service
  systemctl start pm2-ubuntu.service
fi

echo "OVH disk and boot hardening installed"