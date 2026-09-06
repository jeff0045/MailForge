#!/bin/bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DEVICE=
FORMAT_EMPTY=false
DELETE_ROOT_COPY=false
APPLY=false
PG_DIR=/var/lib/postgresql
STAGE=/mnt/pgdata-new
OLD=/var/lib/postgresql.root-backup
SWITCHED=false

usage() {
  cat <<'EOF'
Usage:
  sudo ./infra/ovh/migrate-postgresql-volume.sh \
    --device /dev/sdX --format-empty-device --apply [--delete-root-copy]

The script refuses mounted or signed devices unless explicitly allowed to
format an otherwise empty device. It validates the complete PM2 dump, performs
an online pre-copy, stops PM2/PostgreSQL for a checksum sync, installs the
mount/service safeguards, and verifies both applications before optional
deletion of the root-disk rollback copy.
EOF
}

while (($#)); do
  case "$1" in
    --device) DEVICE=${2:-}; shift ;;
    --format-empty-device) FORMAT_EMPTY=true ;;
    --delete-root-copy) DELETE_ROOT_COPY=true ;;
    --apply) APPLY=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
$APPLY || { echo "--apply is required" >&2; exit 2; }
[ -b "$DEVICE" ] || { echo "invalid block device: $DEVICE" >&2; exit 1; }
mountpoint -q "$PG_DIR" && {
  echo "$PG_DIR is already a mountpoint; use install-disk-hardening.sh instead" >&2
  exit 1
}
findmnt -rn -S "$DEVICE" | grep -q . && {
  echo "$DEVICE is already mounted" >&2
  exit 1
}
[ ! -e "$OLD" ] || { echo "rollback path already exists: $OLD" >&2; exit 1; }

node - /home/ubuntu/.pm2/dump.pm2 <<'NODE'
const fs = require("fs");
const names = new Set(JSON.parse(fs.readFileSync(process.argv[2])).map((p) => p.name));
for (const required of ["mailforge", "brain"]) {
  if (!names.has(required)) throw new Error(`PM2 dump missing ${required}`);
}
NODE

if wipefs -n "$DEVICE" | grep -q .; then
  echo "$DEVICE has an existing filesystem signature; refusing to overwrite" >&2
  exit 1
fi
$FORMAT_EMPTY || {
  echo "--format-empty-device is required to create the ext4 filesystem" >&2
  exit 2
}

rollback() {
  rc=$?
  if [ "$SWITCHED" = true ]; then
    systemctl stop pm2-ubuntu.service postgresql.service 2>/dev/null || true
    umount "$PG_DIR" 2>/dev/null || true
    awk '$2 != "/var/lib/postgresql" { print }' /etc/fstab > /etc/fstab.rollback
    install -m 0644 /etc/fstab.rollback /etc/fstab
    rm -f /etc/fstab.rollback
    rmdir "$PG_DIR" 2>/dev/null || true
    mv "$OLD" "$PG_DIR"
    systemctl start postgresql.service 2>/dev/null || true
    systemctl start pm2-ubuntu.service 2>/dev/null || true
  else
    systemctl start postgresql.service 2>/dev/null || true
    systemctl start pm2-ubuntu.service 2>/dev/null || true
    umount "$STAGE" 2>/dev/null || true
  fi
  exit "$rc"
}

post_switch_failure() {
  rc=$?
  echo "post-cutover verification failed; the new mounted copy and $OLD were retained" >&2
  systemctl start postgresql.service 2>/dev/null || true
  systemctl start pm2-ubuntu.service 2>/dev/null || true
  exit "$rc"
}
trap rollback ERR

mkfs.ext4 -F -L pgdata "$DEVICE"
install -d -m 0755 "$STAGE"
mount "$DEVICE" "$STAGE"
chown postgres:postgres "$STAGE"

rsync -aHAX --numeric-ids --info=progress2 "$PG_DIR/" "$STAGE/"

systemctl stop pm2-ubuntu.service
systemctl stop postgresql.service
rsync -aHAX --numeric-ids --delete --checksum "$PG_DIR/" "$STAGE/"

umount "$STAGE"
mv "$PG_DIR" "$OLD"
install -d -o postgres -g postgres -m 0755 "$PG_DIR"
uuid=$(blkid -s UUID -o value "$DEVICE")
printf 'UUID=%s /var/lib/postgresql ext4 defaults 0 2\n' "$uuid" >>/etc/fstab
mount "$PG_DIR"
SWITCHED=true
trap post_switch_failure ERR

"$SCRIPT_DIR/install-disk-hardening.sh"
systemctl start postgresql.service
sudo -u postgres pg_isready
systemctl start pm2-ubuntu.service
sleep 10
"$SCRIPT_DIR/verify-disk-hardening.sh"

trap - ERR
if $DELETE_ROOT_COPY; then
  rm -rf --one-file-system "$OLD"
  fstrim -v / || true
else
  echo "rollback copy retained at $OLD"
fi
echo "PostgreSQL volume migration complete"