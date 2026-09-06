#!/usr/bin/env bash
# Deploy OVH VPS1 per-IP sending wiring (idempotent), DB-driven.
#
# Background (verified 2026-05-09):
# The 9 "OVH VPS IP1-10" mailforge nodes connect to localhost:10013/10204/.../10018
# on the OVH VPS1 postfix relay. Each smtpd listener in /etc/postfix/master.cf has
# `content_filter=smtpXXX:` which routes to a smtp client transport with
# `smtp_bind_address=<dedicated IP>` and `smtp_helo_name=mail.<domain>`. So per-port
# routing already gives per-IP separation -- BUT only if (a) the IP is actually
# bound to ens3 and (b) sender domain matches the IP's HELO name.
#
# T-21 (2026-05-09): assignments now live in sending_domains (columns
# outbound_ip, postfix_transport, listener_port, helo_hostname). This script:
#   1. Calls script/gen-postfix-sender-config.ts to render the
#      sender_transport map and a JSON manifest of active transports.
#   2. SCPs the rendered files to the VPS.
#   3. For each active transport: ensures the IP is bound on ens3 (adds
#      to netplan if missing), ensures master.cf has a matching smtpXXX
#      transport block + 127.0.0.1:<port> listener (idempotent grep), and
#      patches stale smtp_helo_name values to match the DB (only when the
#      current HELO is one of the known mailN.play-777-now.com placeholders
#      — never clobbers operator-set values).
#   4. Installs sender_transport, postmap, wires
#      sender_dependent_default_transport_maps in main.cf, postfix reload.
#
# Adding a new dedicated-IP domain is now:
#     UPDATE sending_domains
#        SET outbound_ip='<ip>', postfix_transport='smtpNNN',
#            listener_port=NNNN, helo_hostname='mail.<domain>'
#      WHERE domain='<domain>';
#     ALLOW_PROD_DB_FROM_DEV=true npx tsx script/deploy-t6-dedicated-ips.ts --apply
#     bash script/deploy-ovh-sender-transport.sh
#
# Required env: OVH_SSH_USER, OVH_SSH_HOST, OVH_SSH_PASSWORD, ALLOW_PROD_DB_FROM_DEV=true.
# Optional env (legacy): CANADA777_ONLINE_IP — still honored as a fallback when the
# canada777.online row's outbound_ip is NULL. New deployments should set the column.

set -euo pipefail

if [ -z "${OVH_SSH_PASSWORD:-}" ] || [ -z "${OVH_SSH_USER:-}" ] || [ -z "${OVH_SSH_HOST:-}" ]; then
  echo "ERROR: OVH_SSH_USER / OVH_SSH_HOST / OVH_SSH_PASSWORD must be set." >&2
  exit 2
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "ERROR: jq is required to parse the manifest. Install it (apt install jq) and re-run." >&2
  exit 2
fi

export SSHPASS="$OVH_SSH_PASSWORD"

# ---- 1. Generate sender_transport + manifest from sending_domains ----
GEN_OUT="$(mktemp -d)"
trap 'rm -rf "$GEN_OUT"' EXIT
echo "Generating postfix config from sending_domains -> $GEN_OUT"
ALLOW_PROD_DB_FROM_DEV="${ALLOW_PROD_DB_FROM_DEV:-true}" \
  npx tsx script/gen-postfix-sender-config.ts "$GEN_OUT"

MAP_FILE="$GEN_OUT/sender_transport"
MANIFEST="$GEN_OUT/mastercf-fragments.json"
[ -s "$MAP_FILE" ] || { echo "ERROR: $MAP_FILE was not generated or is empty." >&2; exit 2; }
[ -s "$MANIFEST" ] || { echo "ERROR: $MANIFEST was not generated or is empty." >&2; exit 2; }

TRANSPORT_COUNT=$(jq '.transports | length' "$MANIFEST")
if [ "$TRANSPORT_COUNT" = "0" ]; then
  echo "WARN: zero active transports in DB — proceeding will install an empty sender_transport map." >&2
fi
echo "Loaded $TRANSPORT_COUNT active transport(s) from sending_domains."

# ---- 2. Push files to the VPS ----
sshpass -e scp -o StrictHostKeyChecking=no -o ConnectTimeout=15 \
  "$MAP_FILE" "$OVH_SSH_USER@$OVH_SSH_HOST:/tmp/sender_transport.new"
sshpass -e scp -o StrictHostKeyChecking=no -o ConnectTimeout=15 \
  "$MANIFEST" "$OVH_SSH_USER@$OVH_SSH_HOST:/tmp/mastercf-fragments.json"

# ---- 3. Apply remotely ----
# Pass the manifest path so the remote bash can iterate the transports.
sshpass -e ssh -o StrictHostKeyChecking=no -o ConnectTimeout=15 \
  "$OVH_SSH_USER@$OVH_SSH_HOST" "bash -s" <<'REMOTE'
set -euo pipefail

MANIFEST=/tmp/mastercf-fragments.json
if ! command -v jq >/dev/null 2>&1; then
  echo "ERROR: jq is required on the remote VPS to parse the manifest." >&2
  exit 2
fi

# 3a. Fix cloud-init netplan parse error (idempotent) so all failover IPs
#     come up at boot, not just the ones that happened to be applied first.
if sudo -n head -1 /etc/netplan/50-cloud-init.yaml | grep -q '^This file is generated'; then
  sudo -n cp -n /etc/netplan/50-cloud-init.yaml "/etc/netplan/50-cloud-init.yaml.bak.$(date +%s)"
  sudo -n sed -i '1{/^This file is generated/s/^/# /}' /etc/netplan/50-cloud-init.yaml
  echo "patched: 50-cloud-init.yaml first-line comment"
fi

# 3b. For each active transport, ensure its IP is in /etc/netplan/60-failover-ips.yaml.
#     yaml indentation matters: copy file, when we see the LAST `- ` entry inside
#     the `addresses:` block of ens3, append a new sibling line right after it.
NETPLAN=/etc/netplan/60-failover-ips.yaml
NETPLAN_PATCHED=0
while IFS= read -r ip; do
  [ -z "$ip" ] && continue
  if ! sudo -n grep -qE "(^|[[:space:]])-[[:space:]]+${ip}/32([[:space:]]|$)" "$NETPLAN"; then
    sudo -n cp -n "$NETPLAN" "${NETPLAN}.bak.t21.$(date +%s)"
    sudo -n awk -v ip="$ip" '
      BEGIN { added=0 }
      /^[[:space:]]+addresses:[[:space:]]*$/ { in_addr=1; print; next }
      in_addr && /^[[:space:]]+-[[:space:]]/ { print; last_indent=match($0,/[^ ]/); next }
      in_addr && !/^[[:space:]]+-[[:space:]]/ {
        if (!added) {
          pad=""; for(i=1;i<last_indent;i++) pad=pad" ";
          print pad "- " ip "/32"
          added=1
        }
        in_addr=0
      }
      { print }
      END {
        if (in_addr && !added) {
          pad=""; for(i=1;i<last_indent;i++) pad=pad" ";
          print pad "- " ip "/32"
        }
      }
    ' "$NETPLAN" | sudo -n tee "${NETPLAN}.new" > /dev/null
    sudo -n install -m 600 -o root -g root "${NETPLAN}.new" "$NETPLAN"
    sudo -n rm -f "${NETPLAN}.new"
    echo "patched: 60-failover-ips.yaml += ${ip}/32"
    NETPLAN_PATCHED=1
  fi
done < <(jq -r '.transports[].ip' "$MANIFEST")

# Tighten failover yaml perms (netplan warns if world-readable).
sudo -n chmod 600 "$NETPLAN" || true

# 3c. Apply netplan -- brings up any missing failover IPs.
sudo -n netplan apply 2>&1 | grep -vE '^(WARNING:root:Cannot call Open vSwitch|$)' || true

# 3d. For each active transport, hard-fail BEFORE we touch master.cf if the IP
#     did not actually come up on ens3 (Postfix would log "Cannot assign requested
#     address" on every send if we let a stale bind through).
BOUND_IPS=$(ip -4 -o addr show ens3 | awk '{print $4}' | sed 's|/.*||' | sort -u)
MISSING=0
while IFS= read -r ip; do
  [ -z "$ip" ] && continue
  if ! echo "$BOUND_IPS" | grep -qx "$ip"; then
    echo "ERROR: ${ip} did not come up on ens3 after netplan apply." >&2
    MISSING=1
  fi
done < <(jq -r '.transports[].ip' "$MANIFEST")
if [ "$MISSING" = "1" ]; then
  echo "  Verify the IP(s) are provisioned at OVH and attached to this server, then re-run." >&2
  exit 3
fi

# 3e. master.cf maintenance (idempotent, snapshotted once if any change).
MCF=/etc/postfix/master.cf
MCF_BACKED_UP=0
backup_mcf() {
  if [ "$MCF_BACKED_UP" = "0" ]; then
    sudo -n cp -n "$MCF" "${MCF}.bak.t21.$(date +%s)"
    MCF_BACKED_UP=1
  fi
}

# 3e-i. Patch stale smtp_helo_name values whose current value is one of the
#       known mailN.play-777-now.com placeholders. We intentionally do NOT
#       clobber operator-set values that look like a real mail.<domain>.
declare -A KNOWN_PLACEHOLDERS=(
  [mail2.play-777-now.com]=1
  [mail3.play-777-now.com]=1
  [mail4.play-777-now.com]=1
  [mail5.play-777-now.com]=1
  [mail6.play-777-now.com]=1
  [mail7.play-777-now.com]=1
  [mail8.play-777-now.com]=1
  [mail9.play-777-now.com]=1
  [mail10.play-777-now.com]=1
)
while IFS=$'\t' read -r transport helo; do
  [ -z "$transport" ] && continue
  cur=$(sudo -n awk -v s="^${transport} " '$0 ~ s {found=1} found && /smtp_helo_name=/ {sub(/.*smtp_helo_name=/,""); print; exit}' "$MCF" || true)
  if [ -n "$cur" ] && [ "$cur" != "$helo" ] && [ -n "${KNOWN_PLACEHOLDERS[$cur]:-}" ]; then
    backup_mcf
    sudo -n sed -i "s|smtp_helo_name=${cur}|smtp_helo_name=${helo}|g" "$MCF"
    echo "patched: ${transport} smtp_helo_name ${cur} -> ${helo}"
  fi
done < <(jq -r '.transports[] | [.transport, .helo] | @tsv' "$MANIFEST")

# 3e-ii. Append entirely new transport blocks + their 127.0.0.1:<port>
#        smtpd listener for any transport not yet present in master.cf.
while IFS=$'\t' read -r domain transport ip port helo; do
  [ -z "$transport" ] && continue
  if ! sudo -n grep -qE "^${transport}[[:space:]]" "$MCF"; then
    backup_mcf
    sudo -n tee -a "$MCF" > /dev/null <<EOF

# === T-21 (2026-05-09): ${domain} dedicated outbound IP (DB-driven) ===
# Transport that pins outbound SMTP to ${ip} with HELO ${helo}.
# Wired by sender_dependent_default_transport_maps (envelope-sender match) AND
# by the 127.0.0.1:${port} smtpd listener below (port-based fallback).
${transport}   unix  -       -       n       -       -       smtp
    -o smtp_bind_address=${ip}
    -o smtp_helo_name=${helo}
    -o syslog_name=postfix-${transport}

# Dedicated smtpd listener for ${domain}'s mailforge node. Anything submitted
# here is force-routed through ${transport} regardless of envelope sender.
127.0.0.1:${port} inet  n       -       n       -       -       smtpd
    -o content_filter=${transport}:
    -o smtpd_authorized_xforward_hosts=127.0.0.0/8
    -o smtpd_client_restrictions=permit_mynetworks,reject
    -o syslog_name=postfix-in-${port}
EOF
    echo "patched: master.cf += ${transport} transport + 127.0.0.1:${port} listener"
  fi
done < <(jq -r '.transports[] | [.domain, .transport, .ip, .port, .helo] | @tsv' "$MANIFEST")

# 3f. Install / postmap the sender_transport file.
sudo -n install -m 644 -o root -g root /tmp/sender_transport.new /etc/postfix/sender_transport
sudo -n postmap /etc/postfix/sender_transport
rm -f /tmp/sender_transport.new

# 3g. Wire it into main.cf (idempotent).
if ! sudo -n grep -q '^sender_dependent_default_transport_maps' /etc/postfix/main.cf; then
  sudo -n cp -n /etc/postfix/main.cf "/etc/postfix/main.cf.bak.$(date +%s)"
  echo 'sender_dependent_default_transport_maps = hash:/etc/postfix/sender_transport' \
    | sudo -n tee -a /etc/postfix/main.cf > /dev/null
  echo "added: sender_dependent_default_transport_maps"
fi

# 3h. Validate + reload (postfix check is non-fatal-friendly).
sudo -n postfix check
sudo -n postfix reload

# 3i. Verify outputs.
echo
echo "=== bound IPs on ens3 ==="
ip -4 -o addr show ens3 | awk '{print $4}'
echo
echo "=== sender_dependent_default_transport_maps ==="
sudo -n postconf sender_dependent_default_transport_maps
echo
echo "=== sample lookups (DB-driven domain set) ==="
while IFS= read -r d; do
  [ -z "$d" ] && continue
  printf '  %-25s -> ' "$d"
  sudo -n postmap -q "$d" hash:/etc/postfix/sender_transport || echo '<default IP 142.44.211.13>'
done < <(jq -r '.transports[].domain' "$MANIFEST")

# Clean up the manifest from /tmp.
rm -f "$MANIFEST"
REMOTE

echo
echo "Done. Tail mail.log for 60s and confirm 'Cannot assign requested address' = 0:"
echo "  sshpass -e ssh \$OVH_SSH_USER@\$OVH_SSH_HOST \"sudo tail -200 /var/log/mail.log | grep -c 'Cannot assign'\""
echo
echo "Then run the alignment validator:"
echo "  ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-ip-helo-alignment.ts"
