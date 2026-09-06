# OVH disk and PM2 recovery

This runbook covers the production host `vps-97ea2e2f`. PostgreSQL 14,
MailForge, and Brain share this host.

## Storage layout and alarm

- `/` remains on the 100 GB root disk.
- `/var/lib/postgresql` is a separate 200 GB ext4 filesystem identified by
  UUID in `/etc/fstab`.
- `/usr/local/sbin/mailforge-disk-guard` checks both `/` and
  `/var/lib/postgresql` every five minutes through
  `mailforge-disk-guard.timer`.
- The guard records a warning at 85% and a critical alarm at 92% in both the
  system journal (`mailforge-disk-guard`) and
  `/var/log/mailforge-disk-guard.log`.

Check both filesystems and the alarm:

```sh
findmnt /var/lib/postgresql
df -hT / /var/lib/postgresql
systemctl status mailforge-disk-guard.timer --no-pager
journalctl -t mailforge-disk-guard --since today
```

Do not start PostgreSQL if the separate filesystem is absent. An unmounted
empty `/var/lib/postgresql` is not a valid fallback data directory.
`infra/ovh/postgresql-data-volume.conf` enforces this with
`RequiresMountsFor` and `ConditionPathIsMountPoint`; PM2 has the same mount
condition and requires PostgreSQL.

## Reproducible host configuration

The canonical host definitions are in `infra/ovh/`:

- `mailforge-disk-guard` plus its service, timer, and logrotate definition
- `postgresql-data-volume.conf` for the mandatory PostgreSQL mount
- `pm2-ubuntu.service` for foreground, systemd-owned resurrection
- `install-disk-hardening.sh` for idempotent installation on a mounted volume
- `migrate-postgresql-volume.sh` for a first-time, explicitly authorized move
- `verify-disk-hardening.sh` for service, alarm, snapshot, port, and reboot
  checks

On the current host, reinstall or reconcile the checked-in configuration:

```sh
sudo ./infra/ovh/install-disk-hardening.sh --restart-services
sudo ./infra/ovh/verify-disk-hardening.sh
```

The installer aborts if `/var/lib/postgresql` is not a mountpoint, if it shares
the root filesystem, or if the PM2 dump lacks MailForge or Brain.

For a new empty volume, review the migration script and pass the intended block
device explicitly. It will not format any device without all three safety
flags:

```sh
sudo ./infra/ovh/migrate-postgresql-volume.sh \
  --device /dev/sdX --format-empty-device --apply
```

The migration retains `/var/lib/postgresql.root-backup` by default. Add
`--delete-root-copy` only after the verification succeeds and root headroom
must be reclaimed.

## Complete PM2 snapshot rule

The production PM2 process list is complete only when it includes both:

- `mailforge` — `/home/ubuntu/mailforge/dist/index.cjs`, port 5000
- `brain` — `/var/www/brain/dist/index.cjs`, port 5001

`pm2 save` overwrites `/home/ubuntu/.pm2/dump.pm2`. Never run it after starting
only MailForge. First validate the live list:

```sh
sudo -u ubuntu -H env PM2_HOME=/home/ubuntu/.pm2 pm2 jlist |
  node -e '
    let s="";
    process.stdin.on("data", d => s += d).on("end", () => {
      const names = new Set(JSON.parse(s).map(p => p.name));
      for (const required of ["mailforge", "brain"]) {
        if (!names.has(required)) throw new Error(`missing ${required}`);
      }
      console.log([...names].join(","));
    });
  '
```

Only after that command passes:

```sh
sudo -u ubuntu -H env PM2_HOME=/home/ubuntu/.pm2 pm2 save --force
stamp=$(date -u +%Y%m%dT%H%M%SZ)
snapshot="/home/ubuntu/.pm2/dump.complete-${stamp}.pm2"
sudo -u ubuntu cp /home/ubuntu/.pm2/dump.pm2 "$snapshot"
sudo chmod 0400 "$snapshot"
sudo chattr +i "$snapshot"
```

The immutable `dump.complete-*.pm2` snapshot is the disaster-recovery source.
The historical `dump.mailforge-only-recovery-*` file is intentionally retained
as incident evidence and must never be restored as the complete process list.

## Restore and verify

The `pm2-ubuntu.service` unit owns the PM2 daemon in foreground/no-daemon mode
and is enabled at boot. PostgreSQL is ordered before PM2.

Restore from the newest validated complete snapshot:

```sh
sudo systemctl stop pm2-ubuntu
sudo -u ubuntu -H env PM2_HOME=/home/ubuntu/.pm2 pm2 kill || true
sudo chattr -i /home/ubuntu/.pm2/dump.pm2 2>/dev/null || true
sudo cp /home/ubuntu/.pm2/dump.complete-YYYYMMDDTHHMMSSZ.pm2 \
  /home/ubuntu/.pm2/dump.pm2
sudo chown ubuntu:ubuntu /home/ubuntu/.pm2/dump.pm2
sudo chmod 0664 /home/ubuntu/.pm2/dump.pm2
sudo systemctl start postgresql
sudo systemctl start pm2-ubuntu
```

Verify the entire recovery, not just one process:

```sh
systemctl is-active postgresql pm2-ubuntu
sudo -u postgres pg_isready
sudo -u ubuntu -H env PM2_HOME=/home/ubuntu/.pm2 pm2 status
ss -ltnp | grep -E ':(5000|5001|5432)\b'
curl -fsS --max-time 10 http://127.0.0.1:5000/ >/dev/null
curl -sS --max-time 10 http://127.0.0.1:5001/ >/dev/null
```

Any HTTP response from Brain on port 5001 proves the listener is alive; its
root route may intentionally return a non-2xx authentication or CSRF response.

For an auditable reboot check:

```sh
sudo ./infra/ovh/verify-disk-hardening.sh --prepare-reboot-check
sudo systemctl reboot
# After SSH returns:
sudo ./infra/ovh/verify-disk-hardening.sh --verify-after-reboot
```

The second command fails unless the boot ID changed and every normal
verification still passes.
