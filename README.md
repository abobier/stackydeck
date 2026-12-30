<p align="center">
  <img src="./docs/icon.jpg" alt="StackyDeck" width="96" />
</p>

# StackyDeck — All-in-one Rust VPS Manager

**[English](./README.md)** | [Français](./README.fr.md)

Lightweight (~30 MB RAM) self-hosted VPS management platform built with **Rust (`axum` + `bollard` + `sysinfo` + SQLite)** and an embedded **React + Vite + Tailwind** interface, deployed cleanly with Docker Compose, Nginx, and Certbot.

## Features
- **Multilingual UI (EN / FR) & Mobile/Tablet Ready (PWA)** — Defaults to English (auto-detects French browser locale) with an instant **EN / FR** toggle, dedicated mobile bottom navigation, touch-friendly card views, full-screen mobile terminal, and `manifest.webmanifest` home-screen install support.
- **Server Dashboard & History** — Real-time CPU, RAM, Swap, NVMe disk, and Network RX/TX via WebSocket, historical charts (15m → 7d) stored in SQLite, and per-container CPU/RAM usage.
- **Docker Compose Stacks** (`/opt/stacks`) — 3 creation modes with automatic **Nginx Proxy Host** creation:
  1. **Guided Wizard (default)** — visual multi-service builder with quick presets (*Simple Web App*, *Uptime Kuma*, *n8n*, *PostgreSQL 16*, *WordPress + MariaDB*), `stackydeck-net` attachment, ports, volumes, env vars, `depends_on`, and live YAML preview.
  2. **YAML Config** — direct `compose.yaml` + `.env` editor with clipboard paste.
  3. **From `docker run`** — converts single or multi-line `docker run` commands into valid `compose.yaml`.
  - Full lifecycle actions (`Up / Update / Restart / Down`) and live stack logs over WebSocket.
- **Containers & Interactive Terminal** — User containers are separated from **protected StackyDeck system containers** (`stackydeck`, `stackydeck-nginx`, `stackydeck-certbot`, `stackydeck-updater`, read-only logs only). Start/stop/restart/delete user containers, live CPU/RAM stats, streaming logs, and an in-browser **PTY terminal (`xterm.js`)**.
- **Nginx Reverse Proxy & Let's Encrypt SSL** — Automatic `nginx -t` validation with rollback on error, dynamic Docker DNS resolution, WebSocket support, one-click SSL issuance, and automatic renewal.
- **Secure by Default** — Only ports **22, 80, and 443** are exposed (port `3001` stays bound to `127.0.0.1`). The installer sets up HTTPS on `https://deck.<your-domain>` (or `https://deck.<IP>.sslip.io` if you don't have a domain yet), asks for your email (used for both Let's Encrypt and the default admin username), and auto-generates a 20-character initial password that can be changed after signing in.
- **Update Notifications & One-Click Self-Update (GitHub Releases)** — Cached check (every 6h) against GitHub Releases displays a version badge, top banner, and a **one-click "Update now" button** directly in the web UI (pulls the new image first, restarts cleanly via an ephemeral helper container, and reloads automatically), with `./install.sh --update` as CLI fallback whenever a newer `v*` release is published (`git tag vX.Y.Z && git push origin vX.Y.Z`).

---

## Quick Install (Debian 12 / Ubuntu)

### Method 1 — Automatic installer (recommended, prebuilt GHCR image)
```bash
curl -fsSL https://raw.githubusercontent.com/abobier/stackydeck/main/install.sh -o install.sh
bash install.sh
```
- Pulls **`ghcr.io/abobier/stackydeck:latest`** (built automatically via GitHub Actions — no Rust compilation needed on your VPS).
- Asks for your **timezone**, **domain** (`example.com` → `deck.example.com`, or leave empty for `deck.<IP>.sslip.io`), and **email address** (required for default SSL + initial admin login).
- Generates a random 20-character initial password saved to `.env` (`chmod 600`) and displayed at the end of setup. You'll see a reminder banner to change it after signing in.
- Non-interactive mode:
  ```bash
  STACKYDECK_ADMIN_EMAIL=you@example.com ./install.sh -y
  ```
- Reconfigure domain / email / SSL later: `./install.sh --reconfigure`
- Reset admin account / generate a new password: `./install.sh --reset-password`
- Update StackyDeck in one command: `./install.sh --update`
- Force local build from source: `./install.sh --build`

### Method 2 — Manual setup (prebuilt GHCR image)
```bash
sudo mkdir -p /opt/stacks /opt/stackydeck
sudo chown -R "$USER:$USER" /opt/stacks /opt/stackydeck
git clone https://github.com/abobier/stackydeck.git /opt/stackydeck
cd /opt/stackydeck
cp -n .env.example .env
# Edit .env to set STACKYDECK_ADMIN_DOMAIN, STACKYDECK_ADMIN_EMAIL, and STACKYDECK_ADMIN_PASSWORD
docker compose pull && docker compose up -d
```

---

## Exposing an App behind Nginx Proxy & SSL

In your stack's `compose.yaml`, attach your service to the external `stackydeck-net` network (no public host ports needed):

```yaml
services:
  my-app:
    image: louislam/uptime-kuma:1
    restart: unless-stopped
    networks:
      - stackydeck-net

networks:
  stackydeck-net:
    external: true
```

Then go to **Nginx Proxy & SSL** → **New proxy host**, point your domain to `my-app` and its internal port, and click the **lock icon** to issue a Let's Encrypt certificate.

---

## Fallback SSH Tunnel & CLI Domain Recovery

Port `3001` is bound to `127.0.0.1` only. If you ever need direct access without Nginx:

```bash
ssh -L 3001:127.0.0.1:3001 <USER>@<VPS_IP>
```

Then open **http://localhost:3001**.

To inspect or recover the StackyDeck admin domain directly over SSH if browser access is lost:

```bash
# List base domain, standalone homepage, and all Nginx proxy hosts
docker exec -it stackydeck stackydeck list-domains

# Restore the admin domain, sync Nginx/homepage, and issue Let's Encrypt SSL
docker exec -it stackydeck stackydeck recover-domain deck.yourdomain.com --email you@yourdomain.com

# HTTP-only emergency recovery (skip SSL certificate issuance)
docker exec -it stackydeck stackydeck recover-domain deck.yourdomain.com --no-ssl
```
