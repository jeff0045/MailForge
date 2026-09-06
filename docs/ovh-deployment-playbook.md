# OVH Deployment Playbook (Node + Express + Vite → PM2 + Nginx)

A reusable, end-to-end guide for publishing a Node.js web application (Express API
+ Vite/React SPA, single-port) to an **OVH VPS/dedicated server**, using the same
mechanism this project (MailForge) uses in production.

> This is a portable template. Replace the example names/domains/paths
> (`myapp`, `app.example.com`, `/home/ubuntu/myapp`, port `5000`) with your own.
> Nothing here depends on Replit — the app is *developed* on Replit but *runs*
> exclusively on OVH.

---

## 1. The deployment model (how it fits together)

```
        Internet (HTTPS :443)
                │
                ▼
        ┌───────────────┐   Let's Encrypt cert (certbot, auto-renew)
        │     Nginx     │   TLS termination + reverse proxy
        │  (systemd)    │
        └──────┬────────┘
               │ proxy_pass http://127.0.0.1:5000
               ▼
        ┌───────────────┐
        │  Node app     │   single process, listens 0.0.0.0:5000
        │  dist/index.cjs│  (serves BOTH the API and the built SPA)
        │  (PM2 fork)   │
        └──────┬────────┘
               │
               ▼
        ┌───────────────┐
        │  PostgreSQL   │   local or managed (e.g. OVH managed Postgres)
        └───────────────┘

   PM2 (process manager) ── keeps the Node app alive, restarts on crash/reboot
   cron watchdog ────────── independent liveness check + auto-restart
```

Key properties of this model:

- **One Node process, one port.** The server serves the API *and* the compiled
  frontend (`dist/public`) from the same Express instance on port `5000`. There is
  no separate frontend host.
- **Nginx is only a reverse proxy + TLS terminator.** It does not serve files.
- **PM2 owns the process lifecycle** (start, restart, reboot-resurrect, logs).
- **The app is deployed as a pre-built bundle**, not as raw source that runs via a
  dev server. `npm run build` produces `dist/index.cjs` (server) and
  `dist/public/` (client).
- **Single instance only.** Running a second copy against the same database
  (e.g. a Replit Autoscale deploy + the OVH instance) causes duplicate
  background workers and double-processing. Pick one production host.

---

## 2. Application requirements (make your app OVH-ready)

Your app needs three things in `package.json`:

```jsonc
{
  "scripts": {
    "dev":   "NODE_ENV=development tsx server/index.ts",
    "build": "tsx script/build.ts",           // produces dist/ (see §2.1)
    "start": "NODE_ENV=production node dist/index.cjs"
  }
}
```

### 2.1 The build step (`script/build.ts`)

Two artifacts must land in `dist/`:

1. **Client** — Vite builds the SPA into `dist/public/` (`index.html` + `assets/`).
2. **Server** — esbuild bundles `server/index.ts` into a single minified CommonJS
   file `dist/index.cjs`.

Reference build script (esbuild + vite):

```ts
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { rm, readFile } from "fs/promises";

// Deps that are safe/beneficial to bundle INTO dist/index.cjs (fewer files →
// faster cold start). Everything else stays external and is resolved from
// node_modules on the server, so those MUST be installed there (npm ci).
const allowlist = ["express", "drizzle-orm", "zod", "nodemailer", /* ... */];

async function buildAll() {
  await rm("dist", { recursive: true, force: true });

  console.log("building client...");
  await viteBuild();                            // → dist/public/

  console.log("building server...");
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  const allDeps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ];
  const externals = allDeps.filter((d) => !allowlist.includes(d));

  await esbuild({
    entryPoints: ["server/index.ts"],
    platform: "node",
    bundle: true,
    format: "cjs",
    outfile: "dist/index.cjs",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    external: externals,                        // not bundled → need node_modules
    logLevel: "info",
  });
}

buildAll().catch((e) => { console.error(e); process.exit(1); });
```

> **Gotcha — the build allowlist.** Any dependency you want bundled must be listed
> in `allowlist`. If you add a new npm dependency that the server imports and it is
> NOT in the allowlist, it stays external and must exist in the server's
> `node_modules` (installed by `npm ci`). If it is neither bundled nor installed,
> PM2 will crash-loop on `Cannot find module`.

### 2.2 The server entrypoint must bind correctly

```ts
// Listen on the env PORT (default 5000), on 0.0.0.0 so Nginx can reach it.
const port = parseInt(process.env.PORT || "5000", 10);
httpServer.listen({ port, host: "0.0.0.0" }, () => {
  console.log(`serving on :${port}`);
});
```

- Bind `0.0.0.0`, not `127.0.0.1`-only, unless Nginx is on the same host (it is,
  in this model — either is fine, `0.0.0.0` is more forgiving).
- Read the port from `process.env.PORT`; keep `5000` as the default.
- In production, Express must also serve the built SPA (`dist/public`) and provide
  a catch-all route that returns `index.html` for client-side routing.

---

## 3. One-time server provisioning

Run once on a fresh OVH Ubuntu box. Installs the runtime, Postgres, PM2, Nginx.

```bash
#!/bin/bash
set -e

# System
sudo apt-get update -y

# Node.js 20 (nodesource)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# PostgreSQL (skip if you use a managed DB such as OVH Managed Postgres)
sudo apt-get install -y postgresql postgresql-contrib
sudo systemctl enable --now postgresql
sudo -u postgres psql -c "CREATE USER myapp WITH PASSWORD 'CHANGE_ME';"          || true
sudo -u postgres psql -c "CREATE DATABASE myapp OWNER myapp;"                     || true
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE myapp TO myapp;"       || true

# PM2 (global) + Nginx
sudo npm install -g pm2
sudo apt-get install -y nginx
sudo systemctl enable --now nginx

echo "Node:  $(node -v)"
echo "npm:   $(npm -v)"
echo "PM2:   $(pm2 -v)"
echo "PG:    $(psql --version)"
```

Create the app directory and a place for it to live:

```bash
mkdir -p /home/ubuntu/myapp
```

---

## 4. Secrets & environment (`.env.production`)

**Never** bake secrets into `ecosystem.config.cjs` or the bundle. Put them in a
locked-down env file the process manager loads:

```bash
# /home/ubuntu/myapp/.env.production   (chmod 600, owned by the run user)
NODE_ENV=production
PORT=5000
DATABASE_URL=postgres://myapp:CHANGE_ME@127.0.0.1:5432/myapp
SESSION_SECRET=...
# ...all other app secrets
```

```bash
chmod 600 /home/ubuntu/myapp/.env.production
chown ubuntu:ubuntu /home/ubuntu/myapp/.env.production
```

> **Gotcha — adding a brand-new env key.** `pm2 restart --update-env` re-reads
> PM2's saved dump, NOT `ecosystem.config.cjs`. So a *newly added* key in
> `.env.production` will NOT load on a plain restart. To load a new key you must
> re-evaluate the ecosystem file:
> ```bash
> pm2 delete myapp && pm2 start ecosystem.config.cjs --update-env && pm2 save
> ```
> Verify the key is live: it should appear in BOTH `pm2 jlist` (pm2_env) AND, in
> fork mode, `/proc/<pid>/environ`. Existing keys whose *values* changed load fine
> with a normal `--update-env` restart.

---

## 5. PM2 process config (`ecosystem.config.cjs`)

Lives on the server at `/home/ubuntu/myapp/ecosystem.config.cjs`. It points PM2 at
the built bundle and loads the env file.

```js
// ecosystem.config.cjs
const fs = require("fs");
const path = require("path");

// Load .env.production into a plain object for PM2's `env`.
function loadEnv(file) {
  const out = {};
  const p = path.join(__dirname, file);
  if (!fs.existsSync(p)) return out;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

module.exports = {
  apps: [
    {
      name: "myapp",
      script: "dist/index.cjs",     // MUST match the build output path
      cwd: "/home/ubuntu/myapp",
      exec_mode: "fork",            // single instance (see §1)
      instances: 1,
      max_memory_restart: "512M",
      env: loadEnv(".env.production"),
      out_file: "/home/ubuntu/.pm2/logs/myapp-out.log",
      error_file: "/home/ubuntu/.pm2/logs/myapp-error.log",
    },
  ],
};
```

> **Gotcha — `script` path drift.** If `script/build.ts` changes the output name
> or the ecosystem `script` points at the wrong file, PM2 fails to start. Keep
> them in lockstep at `dist/index.cjs`.

First start + persistence:

```bash
cd /home/ubuntu/myapp
npm ci                    # install deps (external deps needed at runtime)
npm run build             # produce dist/
npm run db:push           # apply schema (if using drizzle-kit) — optional
pm2 start ecosystem.config.cjs --update-env
pm2 save                  # persist the process list (REQUIRED — see gotcha)
pm2 startup               # print the systemd command to run so PM2 survives reboot
```

> **Gotcha — `pm2 save` is mandatory.** `pm2 startup` + reboot only restores what
> was last `pm2 save`d. If you ever `pm2 delete` (or the process list changes) and
> then the host reboots WITHOUT a fresh `pm2 save`, `pm2 resurrect` brings back the
> *old* list and your app can come up dead. Always `pm2 save` after any change to
> the process list.

---

## 6. Nginx reverse proxy + HTTPS

Create the vhost, then let certbot add TLS.

```nginx
# /etc/nginx/sites-available/myapp
server {
    listen 80;
    server_name app.example.com;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;          # websockets
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 86400;
    }
}
```

```bash
sudo ln -sf /etc/nginx/sites-available/myapp /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default        # optional
sudo nginx -t && sudo systemctl reload nginx

# TLS via Let's Encrypt (adds :443 + HTTP→HTTPS redirect automatically)
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d app.example.com --non-interactive --agree-tos \
     --email admin@example.com --redirect

# Auto-renewal
sudo systemctl enable --now certbot.timer
```

> Point your DNS `A` record for `app.example.com` at the OVH IP **before** running
> certbot, or the ACME HTTP-01 challenge fails.

---

## 7. Routine deploys (the day-to-day flow)

There are two supported patterns. **Pattern A (build locally, ship artifacts) is
the recommended one** — the server never needs dev toolchain memory to build.

### Pattern A — build locally, rsync artifacts (recommended)

```bash
#!/usr/bin/env bash
set -euo pipefail
OVH_USER="${OVH_USER:-ubuntu}"
OVH_HOST="${OVH_HOST:-YOUR.OVH.IP}"
OVH_PATH="${OVH_PATH:-/home/ubuntu/myapp}"

echo "==> [1/3] Build locally"
npm run build

echo "==> [2/3] Sync dist/ + manifests"
rsync -avz --progress dist/ "${OVH_USER}@${OVH_HOST}:${OVH_PATH}/dist/"
rsync -avz --progress package.json package-lock.json "${OVH_USER}@${OVH_HOST}:${OVH_PATH}/"

echo "==> [3/3] Install prod deps + reload PM2"
ssh "${OVH_USER}@${OVH_HOST}" "cd ${OVH_PATH} && \
  npm ci --omit=dev && \
  pm2 reload ecosystem.config.cjs --update-env && \
  pm2 save"

echo "==> Verify:"
echo "    curl -sS -o /dev/null -w 'health: %{http_code}\\n' https://app.example.com/api/health"
```

### Pattern B — ship source, build on the server

Use only if the server has enough RAM to run the build. Tar the source (excluding
`node_modules`, `.git`, `dist`), scp it, extract, then `npm install && npm run
build && pm2 restart myapp --update-env`. Slower and heavier on the box.

> **CRITICAL gotcha — the frontend bundle is mandatory.** For ANY change that
> touches client/React code you MUST ship the freshly-built `dist/public/`
> (`index.html` + `assets/`). Shipping only the server bundle (`dist/index.cjs`)
> leaves the UI frozen on the previously-deployed SPA — the API changes but the
> pages don't. Pattern A's `rsync dist/` covers this automatically; if you ever
> hand-copy files, copy `dist/index.cjs` AND `dist/public/*`.

> **Gotcha — SSH via password (`sshpass`).** If you authenticate with a password
> instead of a key, `sshpass -e` needs `SSHPASS` exported in the *same* shell:
> `export SSHPASS="$OVH_SSH_PASSWORD"` first. Inline `SSHPASS=... sshpass ...`
> silently fails. Prefer SSH keys where possible.

### Optional: drift check after deploy

To catch "edited source but forgot to rebuild/ship" mistakes, compare the sha256
of the local `dist/index.cjs` + `dist/public/index.html` + an assets listing
against the live server after each deploy. (This project ships
`script/check-bundle-matches-deploy.ts` for exactly this.)

---

## 8. Health checks & watchdog

### App health endpoint

Expose a lightweight `GET /api/health` that returns 200 when the process is up.
Do **not** name it `/health`, `/healthz`, `/ping` if your SPA catch-all would
swallow those paths — keep it under an API prefix the router owns.

### Independent cron watchdog (survives PM2 itself wedging)

```bash
# /usr/local/sbin/myapp-watchdog.sh
#!/bin/bash
CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 http://127.0.0.1:5000/api/health || echo 000)
# Liveness model: ANY HTTP response (2xx/3xx AND 401/403) means Express is up.
# Only 5xx and connection-refused (000) count as DEAD.
case "$CODE" in
  000|5*) echo "$(date) DEAD ($CODE)" >> /var/log/myapp-watchdog.log
          pm2 restart myapp --update-env && pm2 save ;;
esac
```

```bash
sudo chmod +x /usr/local/sbin/myapp-watchdog.sh
echo '* * * * * root /usr/local/sbin/myapp-watchdog.sh' | sudo tee /etc/cron.d/myapp-watchdog
```

> **Gotcha — 401 counts as alive.** If your app has global auth, an unauthenticated
> `/api/health` may return 401. That still proves the process is up, so treat
> 2xx/3xx AND 401/403 as healthy; only 5xx / connect-refused as dead. (Consider
> requiring N consecutive failures before restarting to avoid flapping.)

---

## 9. Database notes

- **Local Postgres**: provisioned in §3. `DATABASE_URL` points at `127.0.0.1:5432`.
- **Managed Postgres (e.g. OVH)**: set `DATABASE_URL` to the managed connection
  string (TLS usually enforced). No local `postgresql` install needed.
- **Schema changes**: `npm run db:push` (drizzle-kit) applies the current schema.
  Run it as part of first-time setup and whenever the schema changes. For
  destructive migrations, take a backup first.
- **Read-only role gotcha**: if the DB role is read-only by default (some managed
  setups), the app must emit `SET default_transaction_read_only = off` on connect,
  or every `COMMIT` silently rolls back.

---

## 10. Deployment checklists

### First-time (new server)
1. [ ] DNS `A` record → OVH IP.
2. [ ] Run the provisioning script (§3): Node 20, Postgres, PM2, Nginx.
3. [ ] `mkdir -p /home/ubuntu/myapp`; put `ecosystem.config.cjs` there.
4. [ ] Create `/home/ubuntu/myapp/.env.production` (chmod 600).
5. [ ] Ship code/artifacts (§7); `npm ci`; `npm run build`; `npm run db:push`.
6. [ ] `pm2 start ecosystem.config.cjs --update-env && pm2 save && pm2 startup`.
7. [ ] Configure Nginx vhost + certbot (§6).
8. [ ] Install the watchdog cron (§8).
9. [ ] `curl https://app.example.com/api/health` → 200.

### Routine (every deploy)
1. [ ] Run the full test/typecheck gate locally.
2. [ ] `npm run build` locally.
3. [ ] rsync `dist/` (BOTH `index.cjs` and `public/`) + `package.json` +
       `package-lock.json`.
4. [ ] `npm ci --omit=dev` on the server (only if deps changed).
5. [ ] `pm2 reload ecosystem.config.cjs --update-env && pm2 save`.
6. [ ] Health check + smoke-test a couple of routes.
7. [ ] If you added a NEW env key: `pm2 delete && pm2 start ecosystem.config.cjs
       --update-env && pm2 save` (not a plain restart).

---

## 11. Gotcha quick-reference

| Symptom | Cause | Fix |
|---|---|---|
| UI unchanged after deploy, API changed | Only shipped `dist/index.cjs`, not `dist/public/` | rsync the whole `dist/`, incl. `public/` |
| New env var not picked up | `pm2 restart` reads saved dump, not ecosystem file | `pm2 delete && pm2 start ecosystem.config.cjs --update-env && pm2 save` |
| App dead after host reboot | Never `pm2 save`d after a process-list change | `pm2 save` after every start/delete; ensure `pm2 startup` is installed |
| PM2 crash-loop `Cannot find module` | New dep neither bundled (allowlist) nor installed | Add to build allowlist OR ensure `npm ci` installs it |
| PM2 won't start | `ecosystem script` path ≠ build output | Keep both at `dist/index.cjs` |
| certbot fails | DNS not pointing at server yet | Set `A` record first, retry |
| Every write silently lost | Read-only DB role default | Emit `SET default_transaction_read_only = off` on connect |
| `sshpass` deploy fails silently | `SSHPASS` not exported in same shell | `export SSHPASS=...` first, or use SSH keys |
| Duplicate sends / double work | Two instances on one DB (e.g. Replit + OVH) | Run ONE production instance only |

---

## 12. Summary — the minimal mental model

1. **Build** → `npm run build` makes `dist/index.cjs` + `dist/public/`.
2. **Ship** → rsync `dist/` + manifests to the OVH box.
3. **Install** → `npm ci --omit=dev` (external deps).
4. **Run** → PM2 runs `dist/index.cjs` on `:5000`, loading `.env.production`.
5. **Expose** → Nginx reverse-proxies `:443` (TLS via certbot) → `:5000`.
6. **Persist** → `pm2 save` + `pm2 startup` so it survives reboots.
7. **Guard** → cron watchdog restarts on hard failure.

Reproduce these seven steps for any new Node+Vite app and it deploys to OVH the
same way this project does.
