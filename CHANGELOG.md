# Changelog

All notable changes to VpsDeck are documented in this file.

## [v0.2.5]
- **Sidebar manual update check**: removes the redundant version badge from the Dashboard header and adds a compact manual refresh icon next to the version pill in the sidebar footer (and mobile header).
- **Hardened update checker**: adds `Cache-Control: no-store`, bypasses `If-None-Match` on forced manual checks, refreshes `current_version` / `update_available` on `304 Not Modified`, adds warning logs, uses a 60s cache TTL matching GitHub's `max-age=60` (still using `ETag` / `304` on automatic checks), and surfaces manual check errors in the update modal instead of failing silently.
- **Dashboard container separation**: splits active running containers into **Active user containers** and **VpsDeck system containers (protected)** with shield badges.
- **Minimized Compose YAML by default**: displays a compact summary bar (file name, line count, service pills) in Compose Stacks by default with a **Show full YAML / Minimize YAML** toggle.

## [v0.2.4]
- **Fixed sidebar footer visibility**: pins the desktop sidebar to the viewport height (`100vh`) while scrolling only the main content pane, so the username, version badge, language toggle, and password/logout buttons always stay visible.
- **Automated GitHub Release changelogs**: adds `CHANGELOG.md` and updates the release workflow to automatically populate GitHub Release descriptions with the changelog summary, Docker image tags, and full compare link.

## [v0.2.3]
- **Proxy & SSL Assistant for unproxied containers**: automatically detects non-VpsDeck containers not linked to a reverse proxy host (with `vpsdeck-net` status, detected ports, and `DB / Backend` badges) and provides a one-click assistant to create the proxy host, attach the container to `vpsdeck-net`, and optionally issue a Let's Encrypt SSL certificate.
- **Dashboard version badge**: displays a clickable `VpsDeck v{version}` badge in the Dashboard header (highlighted when a newer release is available).
- **Default VpsDeck proxy protection**: protects the default VpsDeck proxy host (port `3001`) from accidental deletion (`HTTP 403` + disabled delete button) while still allowing edits and SSL management.
- **Optimized automatic update checks**: checks for new releases automatically while the Dashboard is active and visible, using a shared HTTP client (`pool_max_idle_per_host(0)`), `ETag` / `304 Not Modified`, single-flight coalescing, a 15-minute cache, and a 5-minute error cooldown to minimize VPS RAM/CPU usage.

## [v0.2.2]
- **Auto-close password modal**: automatically closes the Change Password modal and refreshes auth status immediately after a successful password update.

## [v0.2.1]
- **Password change without current password**: authenticated users can now update their password by entering the new password twice (confirmed match + minimum 8 characters) without re-entering the current password.
- **Protected VpsDeck system containers**: separates `vpsdeck`, `vpsdeck-nginx`, `vpsdeck-certbot`, and `vpsdeck-updater` from user Compose stacks/containers and forbids modifying, stopping, restarting, deleting, or opening a terminal in them (`HTTP 403`, read-only logs remain available).
- **Guided Wizard as default**: opens the Guided Compose Wizard by default when creating a new stack and generates unique `container_name` values for proxied services.
- **Automatic Nginx proxy host on stack creation**: automatically creates an HTTP Nginx reverse proxy host for newly created stacks when a base domain is configured.

## [v0.2.0]
- **One-click self-update from the web UI**: adds `POST /api/system/update/apply` and an **Update now** button in the update banner and modal; pulls the new image first, restarts cleanly via an ephemeral `vpsdeck-updater` container using the VpsDeck image itself (zero extra disk usage), and automatically reloads the page once back online.

## [v0.1.0]
- Initial public release of **VpsDeck**: lightweight all-in-one Rust (`axum` + `bollard` + `sysinfo` + SQLite) and embedded React + Vite + Tailwind VPS manager.
- Real-time server dashboard (CPU, RAM, Swap, NVMe disk, network RX/TX) over WebSocket with 15m–7d SQLite history and active container metrics.
- Docker Compose stack management with 3 creation modes (YAML editor, Guided Wizard with presets, `docker run` converter), lifecycle actions, and live logs.
- Container management with live logs and an interactive `xterm.js` PTY terminal.
- Nginx Reverse Proxy & Let's Encrypt SSL management with automatic `nginx -t` validation and rollback.
- Multilingual EN / FR interface (English default), password visibility toggle, default SSL/admin setup installer (`install.sh`), minimal Alpine musl image on GHCR, and GitHub Releases update notifications.
