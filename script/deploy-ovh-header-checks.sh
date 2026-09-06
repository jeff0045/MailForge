#!/usr/bin/env bash
# Deploy postfix smtp_header_checks on OVH VPS1 to strip the loopback
# Received header that mailforge nodes generate when handing off to the
# local relay. Idempotent — safe to re-run.
#
# Background:
#   The 9 mailforge nodes connect to 127.0.0.1:10013/10204/.../10018 on
#   VPS1's postfix relay. Postfix records that hop as
#     Received: from localhost (localhost [127.0.0.1]) by mail.<host> ...
#   That header is then forwarded to the recipient MTA (Gmail/Yahoo/etc).
#   Inbound spam filters penalise mail whose Received chain contains
#   loopback / RFC1918 IPs because it's a classic snowshoe / open-relay
#   tell. We can't fix it from mailforge code (the header is added by
#   the relay AFTER mailforge hands off DATA), so the fix lives in
#   postfix smtp_header_checks on the relay itself.
#
# Strategy:
#   smtp_header_checks runs on OUTBOUND mail (smtp client transport),
#   NOT on inbound (header_checks). We point it at a regexp(5) map and
#   match on any Received: header whose body mentions 127.0.0.1 or [127.
#   We use IGNORE — postfix silently drops the matched header line and
#   keeps every other Received header in the chain intact.
#
# What it does NOT touch:
#   - inbound header_checks (would risk breaking VERP / bounce parsing)
#   - the Received header added by the *recipient* MTA (we can't)
#   - any other Received hop in the chain — only the loopback one
#
# Required env: OVH_SSH_USER, OVH_SSH_HOST, OVH_SSH_PASSWORD.
# Verify after deploy: send one test mail through any OVH node and view
# the raw source at the recipient — there should be no Received line
# mentioning 127.0.0.1 or "from localhost".

set -euo pipefail

if [ -z "${OVH_SSH_PASSWORD:-}" ] || [ -z "${OVH_SSH_USER:-}" ] || [ -z "${OVH_SSH_HOST:-}" ]; then
  echo "ERROR: OVH_SSH_USER / OVH_SSH_HOST / OVH_SSH_PASSWORD must be set." >&2
  exit 2
fi

export SSHPASS="$OVH_SSH_PASSWORD"

# Render the regexp map locally so we can checksum it before/after.
TMPDIR_LOCAL="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_LOCAL"' EXIT
MAP_LOCAL="$TMPDIR_LOCAL/header_checks_smtp_out"

cat > "$MAP_LOCAL" <<'MAPEOF'
# /etc/postfix/header_checks_smtp_out - mailforge T-OVH-50
# Strips the loopback Received hop the relay adds when mailforge nodes
# submit via 127.0.0.1:10xxx. IGNORE drops only the matched header line;
# all other headers (including legitimate Received hops) pass through.
#
# Match shape (postfix unfolds multi-line headers before applying):
#   Received: from <something> (<...> [127.0.0.1]) by <relay> ...
#   Received: from localhost (localhost [127.0.0.1]) by ...
#
# Patterns are POSIX ERE (postfix regexp(5)) — no \b/\d/PCRE-isms. The
# bracketed form `[127.0.0.1]` is what postfix itself emits for the
# loopback hop, so it covers the real case. The "from localhost" line
# covers the alias spelling. Anchored on `^Received:` so other headers
# (Subject, X-* etc) that happen to contain 127.0.0.1 in their value
# never match. Trailing `i` flag for case-insensitivity.
/^Received:.*\[127\.0\.0\.1\].*/i                                 IGNORE
/^Received:[[:space:]]+from[[:space:]]+localhost[[:space:]].*/i  IGNORE
MAPEOF

LOCAL_SUM=$(md5sum "$MAP_LOCAL" | awk '{print $1}')
echo "Rendered header_checks_smtp_out (md5=$LOCAL_SUM)"

# Push to a staging path on the relay; the remote script promotes it.
sshpass -e scp -o StrictHostKeyChecking=no -o ConnectTimeout=15 \
  "$MAP_LOCAL" "$OVH_SSH_USER@$OVH_SSH_HOST:/tmp/header_checks_smtp_out.new"

sshpass -e ssh -o StrictHostKeyChecking=no -o ConnectTimeout=15 \
  "$OVH_SSH_USER@$OVH_SSH_HOST" "bash -s" <<'REMOTE'
set -euo pipefail

DST=/etc/postfix/header_checks_smtp_out
SRC=/tmp/header_checks_smtp_out.new
MAINCF=/etc/postfix/main.cf
DST_BAK=""
MAINCF_BAK=""

# Roll back any partial mutation on unexpected failure between here and
# the explicit `trap - EXIT` after the successful postfix reload.
rollback_on_failure() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "ERROR: deploy failed (rc=$rc) — rolling back" >&2
    if [ -n "$DST_BAK" ] && [ -f "$DST_BAK" ]; then
      sudo -n install -m 644 -o root -g root "$DST_BAK" "$DST" || true
      echo "  restored: $DST from $DST_BAK" >&2
    fi
    if [ -n "$MAINCF_BAK" ] && [ -f "$MAINCF_BAK" ]; then
      sudo -n install -m 644 -o root -g root "$MAINCF_BAK" "$MAINCF" || true
      echo "  restored: $MAINCF from $MAINCF_BAK" >&2
    fi
    # Best-effort: try to leave postfix in a working state.
    sudo -n postfix check 2>&1 | sed 's/^/    postfix-check: /' >&2 || true
  fi
  exit $rc
}
trap rollback_on_failure EXIT

# 0. Sanity: the regexp(5) map type must be available. (Should always be
#    on stock postfix, but if not we'd rather fail loudly than silently
#    install a config postfix can't load.)
if ! sudo -n postconf -m | grep -qx regexp; then
  echo "ERROR: postfix on this host does not expose the regexp(5) map type." >&2
  exit 4
fi

# 1. Install the map (only if changed) — preserve perms 644 root:root.
if [ -f "$DST" ] && cmp -s "$SRC" "$DST"; then
  echo "unchanged: $DST"
  CHANGED=0
else
  if [ -f "$DST" ]; then
    DST_BAK="${DST}.bak.t-ovh-50.$(date +%s)"
    sudo -n cp "$DST" "$DST_BAK"
  fi
  sudo -n install -m 644 -o root -g root "$SRC" "$DST"
  echo "installed: $DST"
  CHANGED=1
fi
rm -f "$SRC"

# 1b. Pre-flight regex validation — postmap -q against representative
#     samples. Catches typos in the map that `postfix check` would only
#     surface as a runtime "warning" the first time real mail flows.
#     Each MUST_MATCH sample must produce IGNORE; each MUST_SKIP sample
#     must produce no output (no map hit).
declare -a MUST_MATCH=(
  "Received: from localhost (localhost [127.0.0.1]) by mail.foo777.com (Postfix) with ESMTP id ABC for <a@b>"
  "Received: from mailer (mailer [127.0.0.1]) by relay.example.com with ESMTPSA"
)
declare -a MUST_SKIP=(
  "Received: from mail.foo777.com (mail.foo777.com [51.79.35.180]) by mx.google.com"
  "Received: from edge (edge [127.0.1.1]) by relay"
  "Subject: contains 127.0.0.1 in body"
)
for s in "${MUST_MATCH[@]}"; do
  out=$(sudo -n postmap -q "$s" "regexp:$DST" 2>&1 || true)
  if [ "$out" != "IGNORE" ]; then
    echo "ERROR: regex map failed to IGNORE expected sample:" >&2
    echo "  sample : $s" >&2
    echo "  output : ${out:-<empty>}" >&2
    exit 5
  fi
done
for s in "${MUST_SKIP[@]}"; do
  out=$(sudo -n postmap -q "$s" "regexp:$DST" 2>&1 || true)
  if [ -n "$out" ]; then
    echo "ERROR: regex map matched a header it should NOT have:" >&2
    echo "  sample : $s" >&2
    echo "  output : $out" >&2
    exit 5
  fi
done
echo "validated: regex map matches/skips correctly (4 samples)"

# 2. Wire smtp_header_checks into main.cf (idempotent, never touches the
#    inbound `header_checks` setting).
DESIRED='smtp_header_checks = regexp:/etc/postfix/header_checks_smtp_out'
CUR=$(sudo -n postconf -h smtp_header_checks 2>/dev/null || echo "")
if [ "$CUR" = "regexp:/etc/postfix/header_checks_smtp_out" ]; then
  echo "main.cf: smtp_header_checks already set"
else
  MAINCF_BAK="${MAINCF}.bak.t-ovh-50.$(date +%s)"
  sudo -n cp "$MAINCF" "$MAINCF_BAK"
  if sudo -n grep -qE '^[[:space:]]*smtp_header_checks[[:space:]]*=' "$MAINCF"; then
    sudo -n sed -i "s|^[[:space:]]*smtp_header_checks[[:space:]]*=.*|${DESIRED}|" "$MAINCF"
    echo "main.cf: replaced smtp_header_checks (was: $CUR)"
  else
    echo "$DESIRED" | sudo -n tee -a "$MAINCF" > /dev/null
    echo "main.cf: appended smtp_header_checks"
  fi
  CHANGED=1
fi

# 3. Validate + reload. `postfix check` catches main.cf syntax problems
#    and bad map references; the postmap -q step above caught regex
#    errors. Reload only if something actually changed.
sudo -n postfix check
if [ "$CHANGED" = "1" ]; then
  sudo -n postfix reload
  echo "reloaded: postfix"
else
  echo "no reload needed"
fi

# Success — disarm the rollback trap so the backups are kept on disk
# (operators can diff/restore manually if they ever need to).
trap - EXIT

# 4. Verify the live setting matches what we intended.
echo
echo "=== live smtp_header_checks ==="
sudo -n postconf smtp_header_checks
echo
echo "=== map md5 ==="
md5sum "$DST"
REMOTE

echo
echo "Done. To verify end-to-end:"
echo "  1. Send a test mail through any OVH node (e.g. via mailforge UI)."
echo "  2. View raw source at the recipient — there should be no Received"
echo "     header containing 127.0.0.1 or 'from localhost'."
echo "  3. Optional: tail -f /var/log/mail.log on the relay during the send"
echo "     and confirm no 'header_checks' parse errors are logged."
