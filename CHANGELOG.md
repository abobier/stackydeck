# Changelog

All notable changes to StackyDeck are documented in this file.

## [v0.10.6]
- Fixes Authelia settings integration test assertion (`test_app` already derives `base_domain` from `admin_domain`) — supersedes failed build `v0.10.5`.

## [v0.10.5]
- Makes `no_store_json` generic over `Serialize` in `update.rs` — supersedes failed build `v0.10.4`.

## [v0.10.4]
- Fixes `onClick` handler typing for `handleApplyUpdate` in the update banner (`App.tsx`) — supersedes failed build `v0.10.3`.

## [v0.10.3]
- **Opt-in Unified SSO with Authelia (Lot 1 — Forward Auth)**:
  - Adds optional managed `stackydeck-authelia` container (`authelia/authelia:4.38`, disabled by default) configurable under **Settings → Security** with automatic `auth.<base_domain>` protected proxy host & Let's Encrypt SSL.
  - Automatically syncs StackyDeck users (Argon2id hashes and `admins`/`users` groups) to `/data/authelia/users_database.yml` (`watch: true`) and validates `configuration.yml` with `authelia validate-config` before starting/recreating Authelia (with `.bak` rollback).
  - Adds per-host Authelia Forward Auth (`none` / `one_factor` / `two_factor`, access `all` / `admins`, bypass paths) in **Nginx Proxy & SSL** (`auth_request /internal/authelia/authz` + `Remote-User` / `Remote-Groups` / `Remote-Name` / `Remote-Email` headers), while keeping protected hosts (`deck.`, `apps.`, `auth.`) accessible directly to prevent lockout.
- **Same-minor version rollback (pre-release & stable)**:
  - Adds `GET /api/system/update/versions` and optional `target_version` support on `POST /api/system/update/apply`, strictly restricted to older published releases on the same `MAJOR.MINOR` line.
  - Adds a **Rollback** selector in the **Updates** modal to revert to any earlier pre-release or `.0` stable release with confirmation and live progress.
- Adds unit and integration tests plus translations across all 5 locales (`en`, `fr`, `es`, `it`, `de`).

## [v0.10.2]
- **Exclude internal services from Nginx Proxy & SSL assistant**:
  - Adds persisted backend endpoints `GET /api/proxy/ignored-containers`, `POST /api/proxy/ignored-containers`, and `DELETE /api/proxy/ignored-containers/:name` (admin-only, stored in SQLite `settings` under `proxy_ignored_containers`, normalized & deduplicated).
  - Automatically removes a container from the ignored list when a proxy host is explicitly created for it.
  - Adds a **Do not expose** button both on each unproxied service row in the automatic banner and inside the Proxy & SSL Assistant modal.
  - Adds a discreet, collapsed-by-default **Services excluded from proxy** section at the bottom of **Nginx Proxy & SSL → Hosts** so excluded containers can be reviewed, restored, or configured at any time.
  - Adds unit and integration tests plus translations across all 5 locales (`en`, `fr`, `es`, `it`, `de`).

## [v0.10.1]
- **Global & per-stack Docker Prune in Stacks Compose**:
  - Adds a **Docker Prune** button in the **Stacks Compose** header to clean up unused stopped containers, images, volumes, and networks across all stacks (`POST /api/containers/prune`).
  - Adds a new **`POST /api/stacks/:name/prune`** endpoint and **Prune** buttons on both the selected stack toolbar and multi-select bulk bar to safely prune unused resources scoped to specific Compose stack(s) (`com.docker.compose.project` label filter on containers/volumes/networks, non-forced removal of unused images associated with the stack, `stackydeck` protected with `403`).
  - Extracts a shared `DockerPruneModal` component reused by both **Containers** and **Stacks Compose** with live command previews, stack badges for multi-stack pruning, and execution output in `ExecutionOutputModal`.
  - Updates translations across all 5 locales (`en`, `fr`, `es`, `it`, `de`).

## [v0.10.0]
Summary of all features, improvements, and fixes introduced across pre-releases `v0.9.1` – `v0.9.15`:

### Security Menu & Native Fail2ban / UFW Management
- **Native Fail2ban integration for proxied containers (`v0.9.1`)**: mounts `/var/log/stackydeck-nginx:/var/log/nginx`, adds `./install.sh --setup-fail2ban` (filter & jail targeting `DOCKER-USER` + `copytruncate` logrotate), adds per-host `fail2ban_enabled` toggles in the Create/Edit modal & auto-proxy wizard, `Fail2ban` badges, and a setup modal with live mount status.
- **Dedicated Security admin menu (`v0.9.2`)**: adds `util-linux` (`nsenter`) runtime support for live Fail2ban & UFW management (ban/unban/reload/setup-proxy-jail/jail overrides, UFW toggle/defaults/add/delete with `409` protected-port guard/reload), quick-block from blocked IPs, double confirmation on protected ports, `Settings → Security` tab, and Dashboard shortcut.

### Full-Stack Backups & Stack Import/Export
- **Scheduled full-stack backups in `Settings → Backups` (`v0.9.4`, `v0.9.5`)**: archives all stacks in `STACKS_DIR` into a single `.tar.gz` file under `<backup_dir>/full/` with automatic scheduling (`hourly`, `daily`, `weekly`, `cron`), keep-last-N retention isolated from per-stack exports, constant-memory streaming downloads, and atomic restore with rollback.
- **Stacks Compose `Import/Export` (`v0.9.5`, `v0.9.6`)**: per-stack `.tar.gz` export, export history, and 2-step constant-memory streaming import (up to 1 GB) with conflict resolution (**rename** or **replace** existing stack + optional `docker compose up -d`).

### Multi-Selection, Inline Bulk Actions & Live Streaming Logs
- **Multi-selection & bulk actions (`v0.9.6`, `v0.9.7`)**: adds bulk backend endpoints and multi-select UI (desktop tables + mobile cards) with permanent Portainer-style inline header buttons (zero layout shift) across **Containers**, **Stacks Compose**, **Import/Export**, **Settings → Backups**, **Nginx Proxy & SSL** (hosts & redirections), and **Security** (Fail2ban banned IPs & UFW rules).
- **Stacks Compose "Update all" header button (`v0.9.12`)**: restores a quick **Update all** button between **Refresh** and **New stack** listing all user stacks (excluding protected `stackydeck`) with confirmation and live streaming logs.
- **Unified auto-refresh & real-time streaming logs (`v0.9.2`, `v0.9.8`)**: brings the configurable auto-refresh toolbar (default 10s, pause/resume, manual refresh, smart scroll) to **Containers** logs (`GET /api/containers/:id/logs`), and adds NDJSON real-time streaming logs for single and bulk Compose stack actions (`POST /api/stacks/:name/action/stream`, `POST /api/stacks/bulk/stream`, `X-Accel-Buffering: no`, ANSI stripping, live auto-scroll & copy-while-running in `ExecutionOutputModal`).

### Apps Launcher: Categories, Sorting & Per-App Access Control
- **Configurable app categories & grouped sections (`v0.9.11`, `v0.9.13`, `v0.9.14`)**: adds ordered `app_categories` management (add, inline rename with Unicode case-insensitive SQLite sync across `app_tiles`, reorder, remove) in **Settings → Customization**, auto-registers new categories entered when creating/editing an app (`+ New category...`), displays **Uncategorized** apps at the top followed by ordered category sections, and adds search clear + count-badged category filter pills on both Deck Apps and standalone Homepage.
- **App sorting (`v0.9.11`, `v0.9.13`)**: tracks `created_at` on all app tiles (Compose stacks, proxy hosts, custom tiles) and adds a right-aligned, `localStorage`-persisted sort dropdown (**Default order**, **Name A → Z / Z → A**, **Creation date newest / oldest**).
- **Per-app admin-only visibility (`v0.9.15`)**: adds `admin_only` flag on `app_tiles` (default `false`, visible to everyone), enforced server-side on `GET /api/apps` and `GET /api/homepage/apps`, with a modal toggle and amber **Admin** badge for administrators.

### Navigation, Sticky Headers, Docked Footer & Settings Organization
- **Docked bottom action bar (`v0.9.8`, `v0.9.9`)**: fixes `StickyActionFooter` flush against the left sidebar and window bottom on desktop/tablet (and above mobile bottom nav on smartphones) in **Settings** and **Settings → Backups** (removed from **Stacks Compose**).
- **Flush sticky page headers (`v0.9.10`, `v0.9.11`)**: pins page headers, descriptions, actions, and tabs cleanly to the top of `<main>` (`md:top-0`, zero gap, no overlap with update/password banners) across **Dashboard** (including the server info strip), **Apps** (with filters), **Containers**, **Stacks Compose**, **Nginx Proxy & SSL**, **Security**, and **Settings**, while scrolling naturally on smartphones.
- **Configurable default landing page & logo reset/refresh (`v0.9.10`)**: adds `default_page` setting (`dashboard`, `apps`, `containers`, `stacks`, `proxy`, `security`, `settings`; clamped for non-admins); clicking the top-left **StackyDeck** logo returns to the default page, scrolls to the top, and forces a fresh data reload.
- **Settings `General` / `Customization` tab split (`v0.9.12`)**: separates core server settings (**General**) from **Interface & Sign-in**, **Application Categories**, **Standalone Homepage**, and **404 Redirection** (**Customization**).

### User Accounts & Super-Admin Email Enforcement
- **Plain usernames allowed for admin/user accounts (`v0.9.15`)**: allows simple usernames without email (3–128 chars, no spaces/control chars) when creating `admin` or `user` accounts, while strictly requiring a valid email address for the initial `superadmin` setup (used for Let's Encrypt SSL certificates), with updated labels and hints on Setup and **Settings → Users**.

### Translations & Quality
- **5-language parity & test coverage**: expands translations to **`1170 / 1170` keys** across `en`, `fr`, `es`, `it`, and `de` with 100% tooltip coverage, adds Rust unit/integration tests and Vitest tests, and resolves test/build fixes from `v0.9.3` and `v0.9.14`.

## [v0.9.15]
- **Per-app admin-only access control (`admin_only`)**:
  - Adds `admin_only` column to `app_tiles` with idempotent migration (`backend/src/db.rs`; defaults to `0` so all apps remain visible to both admins and regular users by default).
  - Adds `is_request_admin` (`backend/src/auth.rs`), persists `admin_only` on create/update, and enforces visibility filtering server-side on `GET /api/apps` and `GET /api/homepage/apps` (`backend/src/apps.rs`).
  - Adds a **Restrict to administrators only** checkbox in the Add/Edit App modal and an amber **Admin** badge visible only to admins (`frontend/src/pages/Apps.tsx`, `frontend/src/types.ts`).
- **Plain usernames allowed for admin/user accounts (super-admin email required)**:
  - Enforces a valid email address in `POST /api/auth/setup` (`superadmin`, used for SSL certificates) via `is_valid_email`, while allowing plain usernames without email (3–128 chars, no spaces/control chars) in `POST /api/users` (`backend/src/auth.rs`), with unit tests and integration test `app_admin_only_visibility_and_plain_usernames` (`backend/src/integration_tests.rs`).
  - Updates user creation (`frontend/src/pages/Settings.tsx`) and initial setup/sign-in (`frontend/src/App.tsx`) labels, placeholders, and hints across all 5 locales (`en`, `fr`, `es`, `it`, `de`; `1170 / 1170` keys).

## [v0.9.14]
- **Fix borrow lifetime in `apply_app_category_renames`** (`backend/src/settings.rs`): binds the collected `Vec` before dropping `stmt` (fixes `E0597` from `v0.9.13` CI build). Includes all `v0.9.13` changes (right-aligned Apps sort selector, **Uncategorized** / **Sans catégorie** label, and inline category renaming in Settings).

## [v0.9.13]
- **Apps sort selector aligned to the right**:
  - Moves the sort dropdown in the **Apps** filter toolbar (`frontend/src/pages/Apps.tsx`) to the far right (`sm:ml-auto`).
- **Renamed "Generic" to "Uncategorized"**:
  - Updates `apps.uncategorizedSection`, `apps.modal.categoryNone`, and `settings.appCategories.empty` across all 5 locales (`en`: **Uncategorized**, `fr`: **Sans catégorie**, `es`: **Sin categoría**, `it`: **Senza categoria**, `de`: **Ohne Kategorie**).
- **Inline editing/renaming of app categories in Settings**:
  - Adds `app_category_renames` support (`AppCategoryRename`, `validate_app_category_renames`, `apply_app_category_renames`) in `backend/src/settings.rs` so renaming a category updates all matching `app_tiles` in SQLite (Unicode case-insensitive), with unit and integration tests (`backend/src/integration_tests.rs`).
  - Adds inline edit/confirm/cancel controls in **Settings → Customization → Application Categories** (`frontend/src/pages/Settings.tsx`) with full 5-locale i18n parity (`1162 / 1162` keys).

## [v0.9.12]
- **Settings General tab split into General & Customization**:
  - Splits the **General** tab in `frontend/src/pages/Settings.tsx` into two focused tabs sharing the same save form and docked action bar:
    - **General**: Server & Identity, Proxy & SSL Defaults, Metrics & Storage, and Updates.
    - **Customization**: Interface & Sign-in (default landing page selector + show hostname on login screen), Application Categories, Standalone Homepage, and 404 Redirection / Unknown Subdomains.
- **Stacks Compose "Update all" header button**:
  - Adds an **Update all** button between **Refresh** and **New stack** in `frontend/src/pages/Stacks.tsx` that opens the confirmation modal listing all user stacks (excluding protected `stackydeck`) and streams real-time Compose update logs via `ExecutionOutputModal`.
- **Translations**: adds new keys across all 5 locales (`en`, `fr`, `es`, `it`, `de`; `1160 / 1160` keys).

## [v0.9.11]
- **Flush sticky page headers (zero top gap)**:
  - Removes top padding on `<main>` on `md:` viewports (`md:px-6 md:pt-0 md:pb-6`, adding `md:first:mt-5` on optional top banners) in `frontend/src/App.tsx` and pins `StickyPageHeader` (`frontend/src/components/StickyPageHeader.tsx`) cleanly at `md:top-0 md:-mx-6 md:px-6 md:pt-5` so no content peeks above the pinned header.
- **Configurable app categories, grouped sections & inline creation**:
  - Adds ordered `app_categories` setting (`backend/src/settings.rs`, max 50 categories / 32 chars, case-insensitive deduplication) exposed in `GET/PUT /api/settings`, `GET /api/apps/categories` (`backend/src/apps.rs`, `backend/src/main.rs`), and `GET /api/auth/status` (`backend/src/auth.rs`) including standalone homepage mode.
  - Auto-registers and canonicalizes any new category created while adding or editing an app tile (`POST /api/apps`, `PUT /api/apps/:key`), with unit tests and integration test `app_categories_settings_and_auto_registration` (`backend/src/integration_tests.rs`).
  - Adds an **Application Categories** management card in **Settings → General** (`frontend/src/pages/Settings.tsx`) to add, reorder, and remove categories.
  - Updates **Apps** and standalone **Homepage** (`frontend/src/pages/Apps.tsx`) to pin the filter bar inside `StickyPageHeader`, show **All**, **Generic**, and category pills with tile counts, display uncategorized apps in a top **Generic** section followed by ordered category sections, and replace the modal category text input with a `<select>` plus **`+ New category...`** inline creation.
- **App sorting (name & creation date, ascending/descending)**:
  - Adds `created_at` column to `app_tiles` with idempotent migration (`backend/src/db.rs`), preserves `created_at` on upsert, exposes `created_at` in `AppTileView` across Compose stacks, proxy hosts, and custom tiles (`backend/src/apps.rs`), and tests it in unit and integration tests.
  - Adds a `localStorage`-persisted sort selector in the Apps filter bar (`Default order`, `Name A → Z`, `Name Z → A`, `Creation date newest`, `Creation date oldest`) applied consistently across the flat grid, **Generic**, and every category section, with full 5-locale i18n parity (`en`, `fr`, `es`, `it`, `de`; `1154 / 1154` keys).

## [v0.9.10]
- **Sticky page headers (desktop/tablet, mobile-friendly)**:
  - Adds reusable `StickyPageHeader` component (`frontend/src/components/StickyPageHeader.tsx`) that pins page headers, descriptions, actions, and tabs cleanly to the top of `<main>` on `md:` viewports (theme-aware `bg-slate-950/95` + `backdrop-blur-md`) while flowing naturally on smartphones.
  - Applies `StickyPageHeader` across **Dashboard** (host banner with hostname, IP, OS, kernel, CPU cores, uptime, load, containers + tabs), **Apps** (disabled on standalone homepage), **Containers**, **Stacks Compose**, **Nginx Proxy & SSL**, **Security** (tabs grouped right below header), and **Settings**.
- **Configurable default landing page (`default_page`)**:
  - Adds `default_page` setting (`dashboard`, `apps`, `containers`, `stacks`, `proxy`, `security`, `settings`; default `dashboard`) in `backend/src/settings.rs` with validation, persistence, and unit tests, exposes it in `GET /api/auth/status` (`backend/src/auth.rs`), and adds integration test `settings_default_page_persists_and_exposes_in_auth_status` (`backend/src/integration_tests.rs`).
  - Adds a **Default landing page** selector in **Settings → General (Server & Identity)** (`frontend/src/pages/Settings.tsx`) and full translations across all 5 locales (`en`, `fr`, `es`, `it`, `de`; `1132 / 1132` keys).
- **Top-left StackyDeck logo navigates to default page & refreshes**:
  - Clicking the top-left StackyDeck logo/title (`frontend/src/App.tsx`) navigates to the configured default page (clamped to `dashboard`/`apps`/`settings` for non-admin users), scrolls to the top, and forces a fresh data reload via `pageRefreshKey` even when already on that page.

## [v0.9.9]
- **Docked bottom action bar & Stacks Compose cleanup**:
  - Converts `StickyActionFooter` (`frontend/src/components/StickyActionFooter.tsx`) to a fixed bottom bar docked flush against the left sidebar and bottom of the window on desktop/tablet (`md:left-56 lg:left-60 right-0 bottom-0`) and edge-to-edge above the mobile bottom nav on smartphones (`bottom-[calc(57px+env(safe-area-inset-bottom,0px))]`), with an automatic spacer.
  - Removes `StickyActionFooter` from **Stacks Compose** (`frontend/src/pages/Stacks.tsx`) while keeping real-time Compose streaming logs enabled.
  - Removes the local box override in `frontend/src/components/BackupsPanel.tsx` so it uses the same full-width docked footer as **Settings**.

## [v0.9.8]
- **Sticky bottom action footers on long menus/forms**:
  - Adds a theme-aware `StickyActionFooter` component (`frontend/src/components/StickyActionFooter.tsx`) positioned above mobile navigation (`bottom-16 md:bottom-0`).
  - Pins save/deploy actions in **Settings** (`General`, `Storage & .env`, `Security` tabs with inline feedback), **Settings → Backups** schedule form, and the **Stacks Compose** YAML/`.env` editor (**Save**, **Up**, **Restart**, **Update**).
- **Real-time streaming logs for Compose stack actions**:
  - Adds NDJSON streaming endpoints `POST /api/stacks/:name/action/stream` and `POST /api/stacks/bulk/stream` (`backend/src/stacks.rs`, `backend/src/main.rs`) with `X-Accel-Buffering: no`, `NO_COLOR=1`, `COMPOSE_PROGRESS=plain`, ANSI stripping, `\r`/`\n` line buffering, and unit + integration tests (`backend/src/integration_tests.rs`).
  - Adds `parseNdjsonLines` / `streamNdjsonRequest` (`frontend/src/api.ts`, `frontend/src/api.test.ts`), updates `ExecutionOutputModal.tsx` to render live output with smart auto-scroll and copy-while-running, and wires both single and bulk stack actions in `frontend/src/pages/Stacks.tsx` to stream logs in real time.

## [v0.9.7]
- **Permanent inline bulk action buttons (no layout shift)**:
  - Replaces the dynamically appearing/disappearing bulk action banner with permanent Portainer-style inline buttons directly inside each existing section/card header (`frontend/src/components/BulkActionBar.tsx`, `frontend/src/pages/{Containers,Stacks,Proxy,Security}.tsx`, `frontend/src/components/{StackTransferPanel,BackupsPanel}.tsx`).
  - Buttons remain visible in a muted disabled state when `0` items are selected and become colored and clickable immediately once one or more checkboxes are ticked, with a compact clickable selection-count pill to clear selection.

## [v0.9.6]
- **Multi-selection & bulk actions across operational menus**:
  - **Bulk API endpoints (`backend/src/{docker_api.rs, stacks.rs, backups.rs, proxy.rs, security_admin.rs, main.rs, integration_tests.rs}`)**: adds `POST /api/containers/bulk` (`start`, `stop`, `restart`, `update`, `delete` with bounded concurrency, sequential Compose updates, and system container protection), `POST /api/stacks/bulk` (`up`, `down`, `restart`, `update`, `delete` with `403` protection for `stackydeck`), `POST /api/backups/export-batch` & `POST /api/backups/bulk-delete`, `POST /api/proxy/hosts/bulk` & `POST /api/proxy/redirects/bulk` (`enable`, `disable`, `delete` with single `nginx -t && nginx -s reload` and rollback), and `POST /api/security/fail2ban/unban-bulk` & `POST /api/security/firewall/rules/bulk-delete` (descending UFW deletion + protected-port guard), plus unit and integration tests.
  - **Shared UI & multi-select panels (`frontend/src/components/BulkActionBar.tsx`, `frontend/src/pages/{Containers,Stacks,Proxy,Security}.tsx`, `frontend/src/components/{StackTransferPanel,BackupsPanel}.tsx`, `frontend/src/types.ts`)**: adds reusable `SelectAllCheckbox`, `BulkActionBar`, and `BulkConfirmModal` components and wires multi-selection (desktop tables + mobile cards) into **Containers**, **Stacks Compose**, **Import/Export**, **Settings → Backups**, **Nginx Proxy & SSL** (hosts & redirections, excluding protected domains), and **Security** (Fail2ban banned IPs & UFW rules).
  - **Label & translations**: renames `stacks.tabs.transfer` to **Import/Export** (**Importer/Exporter** in French, **Importar/Exportar** in Spanish, **Importa/Esporta** in Italian) and adds all bulk action translations across `en`, `fr`, `es`, `it`, and `de` (`1128 / 1128` keys).

## [v0.9.5]
- **Full-stack backups moved to Settings & Stack Transfer (Import/Export) in Stacks Compose**:
  - **Settings → Backups (single full `.tar.gz` archive)**: moves automatic backup scheduling (`hourly`, `daily`, `weekly`, `cron`), keep-last-N retention, manual backup trigger, download, and full restore to **Settings → Backups**. Scheduled and manual full backups archive all stacks in `STACKS_DIR` into one `.tar.gz` file under `<backup_dir>/full/` with atomic rollback on restore and isolated retention that preserves per-stack exports (`backend/src/backups.rs`, `frontend/src/components/BackupsPanel.tsx`, `frontend/src/pages/Settings.tsx`).
  - **Stacks Compose → Transfer (export & streaming import)**: renames the Stacks Compose backup tab to **Transfer** with per-stack `.tar.gz` export (plus quick **Export** button in the stack toolbar), saved exports history, and 2-step constant-memory streaming `.tar.gz` import (up to 1 GB) via `POST /api/backups/import/{inspect,commit}` and `DELETE /api/backups/import/stage/:token`. When an imported stack name already exists, a conflict modal lets the user either **use another name** (`rename`) or **replace the existing stack** (`replace`) with optional `docker compose up -d` deployment (`frontend/src/components/StackTransferPanel.tsx`, `frontend/src/pages/Stacks.tsx`, `backend/src/main.rs`).
  - **Tests & translations**: updates unit and integration tests for full multi-stack backup/restore, isolated retention, and streaming import conflict resolution (`409`, `rename`, `replace`), and updates all 5 locales (`en`, `fr`, `es`, `it`, `de`, `1054 / 1054` keys).

## [v0.9.4]
- **Local Stack Backup & Restore system (`STACKS_DIR`)**:
  - **Backend archives, scheduler & API (`backend/Cargo.toml`, `backend/src/{db.rs, stacks.rs, backups.rs, main.rs, integration_tests.rs}`)**: adds `tokio/fs`, the `backup_records` SQLite table, atomic BusyBox-compatible `.tar.gz` backups under `<STACKS_DIR>/.backups` (or a custom directory), keep-last-N retention per stack, safe anti-Zip-Slip validation and atomic restore with optional `docker compose up -d --remove-orphans` redeploy, constant-memory streaming downloads (`GET /api/backups/:id/download`), a background scheduler with a pure-Rust 5-field cron parser (`hourly`, `daily`, `weekly`, `cron`), unit tests, and integration tests.
  - **Stacks UI & 5-language translations (`frontend/src/components/BackupsPanel.tsx`, `frontend/src/pages/Stacks.tsx`, `frontend/src/types.ts`, all 5 locales)**: adds **Stacks / Backups** page tabs, a 1-click **Backup** button on the selected stack, manual backup controls, collapsible automatic schedule & retention settings, filterable backup history (desktop table + mobile cards), streaming download links, and a restore confirmation modal across `en`, `fr`, `es`, `it`, and `de` (`1004 / 1004` keys).

## [v0.9.3]
- **Fix unit test compilation (`backend/src/settings.rs`)**: adds `..Default::default()` to the two `UpdateSettingsPayload` test initializers in `validates_settings_payload_properly` for the new `security_*` fields introduced in `v0.9.2`.

## [v0.9.2]
- **Dedicated Security menu (live Fail2ban & UFW Firewall management)**:
  - **Runtime & setup CLI (`Dockerfile`, `install.sh`)**: adds `util-linux` (`nsenter`) to the Alpine runtime image for host Fail2ban/UFW management and waits up to 5 seconds for `/var/run/fail2ban/fail2ban.sock` after restarting Fail2ban in `./install.sh --setup-fail2ban`.
  - **Host security backend & settings (`backend/src/{security_admin.rs, security.rs, settings.rs, main.rs, integration_tests.rs}`)**: adds strictly-validated Fail2ban & UFW admin endpoints (`GET /api/security/config`, ban/unban/reload/setup-proxy-jail/jail overrides, UFW toggle/defaults/add/delete with `409` protected-port guard/reload) using ephemeral `nsenter` Docker helpers with `LC_ALL=C`, cache invalidation (`invalidate_security_cache`), 6 new validated SQLite settings (`security_management_enabled`, `security_protected_ports`, `security_f2b_{bantime,findtime,maxretry,ignoreip}`), unit tests, and integration tests.
  - **Security UI & Settings tab (`frontend/src/pages/Security.tsx`, `Settings.tsx`, `Dashboard.tsx`, `App.tsx`, `types.ts`, all 5 locales)**: adds the **Security** admin menu (Fail2ban & UFW tabs, edit-jail / ban-IP / add-rule modals, quick-block from blocked IPs, protected-port double confirmation), the **Settings → Security** tab, and a shortcut from the Dashboard Security tab.
- **Unified auto-refresh live logs across Containers & Compose Stacks**:
  - **Container logs snapshot endpoint (`backend/src/{docker_api.rs, main.rs, integration_tests.rs}`)**: adds `GET /api/containers/:id/logs` matching `stacks::get_stack_logs` response shape with safe UTF-8 truncation (`200 KB` max) while preserving `ws_container_logs`.
  - **Containers `LogsModal` auto-refresh toolbar (`frontend/src/pages/Containers.tsx`, all 5 locales)**: replaces the raw WebSocket stream in `LogsModal` with the same auto-refresh toolbar used in Compose Stacks (default 10s interval synced with `stack_logs_refresh_secs`, status pill, updated time, interval selector, pause/resume, manual refresh, visibility-aware polling, smart scroll preservation) and updates Settings copy across `en`, `fr`, `es`, `it`, and `de` (`934 / 934` keys).

## [v0.9.1]
- **Native Fail2ban integration for proxied Docker containers**:
  - **Host-mounted Nginx logs & setup CLI (`docker-compose.yml`, `install.sh`)**: mounts `/var/log/stackydeck-nginx:/var/log/nginx` on `stackydeck-nginx`, creates the log directory with `copytruncate` logrotate on install and `--update`, and adds `./install.sh --setup-fail2ban` to install/configure `/etc/fail2ban/filter.d/stackydeck-proxy.conf` (HTTP & WebDAV `401`/`403`) and `/etc/fail2ban/jail.d/stackydeck-proxy.local` targeting `DOCKER-USER`.
  - **Per-host Fail2ban toggle & API (`backend/src/{db.rs, proxy.rs, stacks.rs, main.rs, integration_tests.rs}`)**: adds `fail2ban_enabled` (`DEFAULT 0`) to `proxy_hosts` with idempotent migration, emits `access_log /var/log/nginx/fail2ban-access.log;` only in active proxying `server` blocks when enabled, adds `GET /api/proxy/fail2ban-info`, and extends unit and integration tests.
  - **Proxy UI & 5-language translations (`frontend/src/types.ts`, `frontend/src/pages/Proxy.tsx`, all 5 locales)**: adds a Fail2ban toggle to the Create/Edit modal and auto-proxy wizard, `Fail2ban` badges on host rows/cards, and a copyable Fail2ban setup modal with live mount status across `en`, `fr`, `es`, `it`, and `de` (`835 / 835` keys).

## [v0.9.0]
Summary of all features, improvements, and fixes introduced across pre-releases `v0.8.1` – `v0.8.11`:

### NPM-Style Redirection Hosts
- **Dedicated Redirection Hosts (`redirect_hosts` SQLite table)**: adds full CRUD and Let's Encrypt SSL provisioning endpoints (`/api/proxy/redirects`, `/api/proxy/redirects/:id`, `/api/proxy/redirects/:id/ssl`) with Nginx injection validation, cross-table domain conflict detection across proxy and redirect hosts, `redirect-<id>.conf` generation with `nginx -t` rollback, and startup synchronization.
- **Nginx Proxy & SSL UI**: adds **Proxy Hosts / Redirections** tabs, responsive desktop table and mobile cards, pinned-header/footer Create/Edit Redirection modal with live Nginx config preview, and shared SSL provisioning modal.

### Default Site & Configurable 404 Handling for Unknown Hosts
- **4 NPM-compatible modes in StackyDeck's native Settings UI (`Settings → General`)**: adds a clean `<select>` dropdown for **No Response (444)** (default), **404 Page** (direct HTML via `/etc/nginx/conf.d/default-site.html` with XSS escaping, or isolated `404.<base_domain>` with synchronous Let's Encrypt HTTP-01 SSL and immediate warning feedback), **Redirect** (302 to a custom URL), and **Custom HTML** (served directly by Nginx).
- **Port 80 & Port 443 handling**: routes unknown HTTP hosts via `server_name ~^.+$;` (without touching port 80 `default_server` in read-only `nginx/nginx.conf`) and configures `listen 443 ssl default_server;` with `ssl_reject_handshake on;` in `444` mode, automatic detection of an external DNS-01 wildcard certificate at `/etc/letsencrypt/live/wildcard.<base_domain>/{fullchain,privkey}.pem`, or a 10-year auto-generated RSA-2048 fallback certificate via `openssl` (`/etc/nginx/conf.d/default-site.{crt,key}`).
- **Strict isolation & clean 404 page**: isolates `404.<base_domain>` via `enforce_homepage_host_isolation` (only `GET`/`HEAD /api/auth/status` allowed, returning `403` on all other `/api/*` endpoints) and removes any **Apps** link from both built-in 404 pages.

### Seamless Base Domain Migration & SSH Recovery
- **Automatic protected host migration**: changing `base_domain` in **Settings** automatically migrates protected admin hosts (`deck.<old>` → `deck.<new>`) and the standalone Homepage (`apps.<old>` → `apps.<new>`), serializes all Certbot executions with a process-wide async mutex (`certbot_lock`), and provisions Let's Encrypt SSL synchronously (falling back to HTTP on failure).
- **Pre-save confirmation & auto-redirect**: shows an inline warning and confirmation modal explaining that StackyDeck's URL will change (with DNS reminder and SSH recovery command), skips bouncing to the dead old host, and automatically redirects to the new admin URL.
- **Proactive desynchronized domain detection**: detects proxy hosts still using an old parent domain (`GET /api/proxy/pending-migrations`), surfaces amber migration banners in **Nginx Proxy & SSL** and **Settings**, and provides a reusable 1-click `DomainMigrationModal` (`POST /api/proxy/migrate-base-domain`).
- **SSH CLI recovery commands**: adds `stackydeck list-domains` and `stackydeck recover-domain <deck.domain.com> [--email <addr>] [--no-ssl]` to restore admin access directly over SSH if browser access is lost.

### Standalone Homepage (`apps.<base_domain>`) & Header Refinements
- **Default domain changed to `apps.<base_domain>`**: replaces `home.<base_domain>` so existing DNS/DynHost entries are preserved, supports bare subdomain labels (e.g. `portal`) or full FQDNs with a live preview badge, and renames the StackyDeck quick-switch shortcut from **Home** to **Apps**.
- **Stacked user row in Homepage header**: places the authenticated username and logout button on a right-aligned row directly above the theme selector, language selector, and **Deck** shortcut.

### CI/CD & Quality
- **Native Node.js 24 GitHub Actions workflow**: upgrades `actions/checkout@v7`, `docker/setup-buildx-action@v4`, `docker/login-action@v4`, `docker/metadata-action@v6`, and `docker/build-push-action@v7` to eliminate Node.js 20 runner deprecation warnings.
- **Translations & Tests**: maintains full 5-language parity (`en`, `fr`, `es`, `it`, `de`, `819 / 819` keys) with 100% tooltip coverage and expands Rust unit and integration test suites (including fixes from `v0.8.3`, `v0.8.6`, and `v0.8.7`).

## [v0.8.11]
- **Remove Apps shortcut from built-in 404 pages (`backend/src/{auth.rs, proxy.rs}`, `frontend/src/App.tsx`, all 5 locales)**:
  - Removes the **Go to Apps** link/button from both the React `404.<base_domain>` page and the static `default-site.html` 404 page, returns `not_found_apps_url: None` on `/api/auth/status`, and updates `notFound.defaultMessage` across `en`, `fr`, `es`, `it`, and `de`.
- **Automatic wildcard TLS cert detection for port 443 `default_server` (`backend/src/proxy.rs`)**:
  - Prefers `/etc/letsencrypt/live/wildcard.<base_domain>/{fullchain,privkey}.pem` (e.g. provisioned via Let's Encrypt DNS-01 / OVH) on port 443 `default_server` when present, eliminating TLS warnings on unknown HTTPS subdomains before redirecting to `404.<base_domain>`, and falls back to the self-signed dummy certificate otherwise.
  - Updates unit and integration tests (`proxy.rs`, `integration_tests.rs`).

## [v0.8.10]
- **Real NPM-style port 443 `default_server`, dummy TLS cert, and synchronous `404.<base>` SSL (`Dockerfile`, `backend/src/{proxy.rs, settings.rs, main.rs}`)**:
  - Adds `openssl` to the runtime Alpine image to generate a 10-year self-signed RSA-2048 fallback certificate (`/etc/nginx/conf.d/default-site.{crt,key}`) when using `404`, `redirect`, or `html` modes on port 443 — mirroring Nginx Proxy Manager's `dummycert.pem`.
  - Adds `listen 443 ssl default_server;` to `fallback-404.conf` (never touching port 80 `default_server`, which stays in read-only `nginx/nginx.conf`), using `ssl_reject_handshake on;` in `444` mode (or when no dummy cert exists) and serving the selected fallback behavior on HTTPS unknown hosts otherwise.
  - Defaults `fallback_404_use_subdomain` to `true` when `base_domain` is set so selecting **404 Page** activates `404.<base_domain>` immediately, and runs Certbot synchronously on Settings save so any SSL error surfaces right away in `fallback_404_warning` (startup keeps background provisioning).
  - Replaces the NPM-imitation radio-card UI in `frontend/src/pages/Settings.tsx` with StackyDeck's native `<select>` dropdown while preserving all 4 options and updating all 5 locales (`en`, `fr`, `es`, `it`, `de`, `819 / 819` keys).
  - Updates unit and integration tests for port 443 `default_server` and `ssl_reject_handshake on;` behavior.

## [v0.8.9]
- **NPM-style Default Site for unknown hosts (`backend/src/{settings.rs, proxy.rs, integration_tests.rs}`, `frontend/src/{types.ts, pages/Settings.tsx}`)**:
  - Replaces the single toggle with 4 selectable radio-card modes matching Nginx Proxy Manager: **404 Page** (direct HTTP 404 via generated `/etc/nginx/conf.d/default-site.html` with XSS escaping, or optional redirect to `404.<base_domain>` with automatic Let's Encrypt SSL), **No Response (444)** (default), **Redirect** (302 to a custom URL), and **Custom HTML** (served directly by Nginx).
  - Switches `fallback-404.conf` to `server_name ~^.+$;` (no `default_server` directive) so exact proxy, redirect, Deck, Apps, and `404.<base>` hosts always take priority while unknown hosts are handled cleanly without modifying read-only `nginx/nginx.conf`.
  - Preserves backward compatibility with legacy `fallback_404_enabled` settings, validates modes & HTML size/null-bytes, updates unit & integration tests, and translates all 5 locales (`en`, `fr`, `es`, `it`, `de`, `818 / 818` keys).

## [v0.8.8]
- **Upgrade GitHub Actions workflow to Node.js 24 native actions (`.github/workflows/docker.yml`)**:
  - Upgrades `actions/checkout` (`@v4` → `@v7`), `docker/setup-buildx-action` (`@v3` → `@v4`), `docker/login-action` (`@v3` → `@v4`), `docker/metadata-action` (`@v5` → `@v6`), and `docker/build-push-action` (`@v6` → `@v7`) to eliminate Node.js 20 runner deprecation warnings.

## [v0.8.7]
- **Fix fallback 404 integration test assertion (`backend/src/integration_tests.rs`)** (superseding the unbuilt `v0.8.6` tag):
  - Updates step 1 of `fallback_404_nginx_config_isolation_and_custom_url` to assert `400 Bad Request` on an invalid custom URL (`ftp://bad.example.be`), since `test_app()` already sets `admin_domain: Some("deck.example.be")` as the derived base domain.
- **Includes all `v0.8.5`–`v0.8.6` features**: NPM-style Redirection Hosts and configurable 404 fallback page / unknown subdomain redirection.

## [v0.8.6]
- **Fix TypeScript build failure in Redirections tab (`frontend/src/pages/Proxy.tsx`)** (superseding the unbuilt `v0.8.5` tag):
  - Replaces nonexistent i18n keys `proxy.statusActive` / `proxy.statusDisabled` with `proxy.enabled` / `proxy.disabled` in the Redirections status badge.
- **Includes all `v0.8.5` features**: NPM-style Redirection Hosts and configurable 404 fallback page / unknown subdomain redirection.

## [v0.8.5]
- **NPM-style Redirection Hosts (`backend/src/{db.rs, proxy.rs, main.rs}`, `frontend/src/pages/Proxy.tsx`)**:
  - Adds the `redirect_hosts` SQLite table and full CRUD + SSL endpoints (`/api/proxy/redirects`, `/api/proxy/redirects/:id`, `/api/proxy/redirects/:id/ssl`) with Nginx injection validation (`validate_redirect_payload`), cross-table domain conflict detection (`find_conflicting_domain`), `redirect-<id>.conf` generation with `nginx -t` rollback, and startup sync (`sync_all_configs`).
  - Adds **Proxy Hosts / Redirections** tabs in **Nginx Proxy & SSL**, responsive desktop table & mobile cards, pinned-header/footer Create/Edit Redirection modal with live Nginx preview, and shared SSL provisioning modal.
  - Adds unit test `renders_redirect_nginx_configs_and_validates_payload` and integration test `redirect_hosts_crud_nginx_files_and_conflict_guard`.
- **Configurable 404 page & unknown subdomain redirection (`backend/src/{settings.rs, proxy.rs, auth.rs, main.rs}`, `frontend/src/{App.tsx, pages/Settings.tsx}`)**:
  - Adds opt-in settings (`fallback_404_enabled`, `fallback_404_url`, `fallback_404_title`, `fallback_404_message`) in **Settings → General** with strict URL & conflict validation against admin, homepage, proxy, and redirect hosts.
  - Generates `/etc/nginx/conf.d/fallback-404.conf` using a leading wildcard (`server_name *.<base_domain>;`, no `default_server` directive) returning `302` to either the built-in `404.<base_domain>` page (with automatic Let's Encrypt HTTP-01 SSL provisioning via `certbot_lock`) or a custom URL; removes cleanly when disabled and syncs on startup.
  - Isolates `404.<base_domain>` via `enforce_homepage_host_isolation` (allows only `GET`/`HEAD /api/auth/status`, returns `403` on all other `/api/*` routes) and renders a clean, themed, localized 404 view with optional **Go to Apps** link.
  - Adds unit tests (`settings.rs`, `proxy.rs`), integration test `fallback_404_nginx_config_isolation_and_custom_url`, and updates all 5 locales (`en`, `fr`, `es`, `it`, `de`, `802 / 802` keys).

## [v0.8.4]
- **Pre-save confirmation & automatic redirect on `base_domain` change**:
  - Adds a live inline warning beneath `base_domain` and a pre-save confirmation modal (`frontend/src/pages/Settings.tsx`) explaining that StackyDeck's access URL (`deck.<old>` → `deck.<new>`, plus `apps.*` if enabled) will change, with DNS reminder and SSH `recover-domain` fallback command.
  - Provisions Let's Encrypt SSL synchronously for migrated protected admin hosts (`migrate_protected_admin_hosts(..., sync_ssl: true)` in `backend/src/proxy.rs`, falling back to HTTP on Certbot failure) and returns `new_admin_url` from `PUT /api/settings` (`backend/src/settings.rs`).
  - Prevents bouncing to the dead old domain's login screen by skipping `onSettingsSaved()` / `loadAll()` when `new_admin_url` targets a different host, automatically redirecting to the new URL with an immediate action button in both `Settings.tsx` and `ExecutionOutputModal.tsx` (`DomainMigrationModal.tsx`, `Proxy.tsx`).
  - Updates all 5 locales (`en`, `fr`, `es`, `it`, `de`, `750 / 750` keys) and extends `base_domain_change_migrates_protected_hosts_and_proposes_app_migration` (`integration_tests.rs`).
- **Stacked user row in standalone Homepage header (`frontend/src/App.tsx`)**: places the authenticated username and logout button on a right-aligned row directly above the theme selector, language selector, and **Deck** shortcut.

## [v0.8.3]
- **Proactive desynchronized domain detection & 1-click migration** (superseding the unbuilt `v0.8.2` tag):
  - Detects proxy hosts (both protected `deck.*` and application hosts, e.g. `*.sslip.io`) that still point to an old parent domain when `base_domain` is already configured (`GET /api/proxy/pending-migrations`, `pending_domain_migrations` in `GET /api/settings`).
  - Extracts a reusable `DomainMigrationModal` (`frontend/src/components/DomainMigrationModal.tsx`) and displays proactive amber migration banners in both **Nginx Proxy & SSL** and **Settings → General → Proxy & SSL**, allowing admins to migrate protected `deck.*` + app hosts and renew Let's Encrypt SSL in one click.
  - Extends `POST /api/proxy/migrate-base-domain` with `include_protected_hosts` and `new_admin_url` response banner.
- **SSH CLI domain recovery commands (`backend/src/main.rs`, `backend/src/proxy.rs`, `README.md`)**:
  - Adds `stackydeck list-domains` to inspect `base_domain`, standalone homepage, and all proxy hosts.
  - Adds `stackydeck recover-domain <deck.domain.com> [--email <addr>] [--no-ssl]` to restore admin access over SSH, rewrite Nginx config, optionally issue Let's Encrypt SSL (falling back to HTTP on Certbot failure), and re-sync the standalone homepage.
- **Test fix**: replaces `build_test_app()` with `test_app("base_domain_mig")` in `backend/src/integration_tests.rs` and adds `proactive_pending_migration_and_cli_recovery`.
- **Includes all `v0.8.2` features**: automatic protected host migration & SSL provisioning on `base_domain` change, process-wide `certbot_lock`, and renaming the StackyDeck **Home** shortcut to **Apps** across all 5 locales (`734 / 734` keys).

## [v0.8.2]
- **Automatic protected host migration & SSL provisioning on `base_domain` change**:
  - Serializes all Certbot executions with a process-wide async mutex (`certbot_lock`) and adds domain-rewriting helpers (`rewrite_domain_base`, `rewrite_host_domains`) plus `effective_admin_domain()` in `backend/src/proxy.rs`.
  - Automatically migrates protected admin hosts (`deck.<old>` → `deck.<new>`) and the standalone Homepage (`apps.<old>` → `apps.<new>`, when enabled) upon changing `base_domain` in **Settings**, updates `bootstrap_admin_host` and `effective_admin_deck_url` to reuse migrated hosts, and triggers background Let's Encrypt issuance when configured.
  - Adds `POST /api/proxy/migrate-base-domain` (`backend/src/main.rs`, `backend/src/proxy.rs`) and a pinned-header/footer **Base Domain Migration** modal + `ExecutionOutputModal` in `frontend/src/pages/Settings.tsx` so admins can selectively migrate application proxy hosts and request/renew SSL certificates (including protected hosts on demand).
- **Rename `Home` shortcut to `Apps` (all 5 locales)**: updates `shell.openHome` and `shell.tooltip.openHome` across `en`, `fr`, `es`, `it`, and `de` (`726 / 726` keys).
- **Tests**: adds unit test `rewrites_domains_for_base_domain_migration` (`proxy.rs`) and integration test `base_domain_change_migrates_protected_hosts_and_proposes_app_migration` (`integration_tests.rs`).

## [v0.8.1]
- **Default standalone Homepage domain changed to `apps.<base_domain>`**:
  - Replaces `home.<base_domain>` with `apps.<base_domain>` as the default standalone Homepage domain so existing `home.<base_domain>` DNS/DynHost entries are not overridden.
  - Allows entering either a bare subdomain label (e.g. `portal` → `portal.<base_domain>`) or a full domain (e.g. `apps.example.com`) in **Settings → General → Standalone Homepage**, backed by `subdomain_label_regex()` and `resolve_homepage_domain()` (`backend/src/settings.rs`).
  - Adds a live resolved-domain preview badge in `frontend/src/pages/Settings.tsx`, updates all 5 locales (`en`, `fr`, `es`, `it`, `de`), and updates backend unit and integration tests (`settings.rs`, `integration_tests.rs`).

## [v0.8.0]
Summary of all features, improvements, and fixes introduced across pre-releases `v0.7.1` – `v0.7.15`:

### Standalone Homepage & Bidirectional SSO
- **Dedicated Homepage domain (`home.<base_domain>`)**: opt-in settings in **Settings → General** (`homepage_enabled`, optional custom `homepage_domain` defaulting to `home.<base_domain>`, and optional `homepage_require_auth`), with automatic Nginx reverse proxy host lifecycle (`home.<base_domain> -> stackydeck:3001`) and background Let's Encrypt SSL provisioning.
- **Read-only app launcher & strict API isolation**: serves visible app tiles via `GET /api/homepage/apps` (never exposing hidden tiles) and enforces `enforce_homepage_host_isolation` returning `403 Forbidden` on all non-allowlisted `/api/*` routes on the homepage domain — even with a superadmin session.
- **Shared SSO session cookie**: shares authentication seamlessly between `deck.<base_domain>` and `home.<base_domain>` via `Domain=<base_domain>`, automatically migrates existing host-only sessions on `/api/auth/status`, clears both cookies on logout, and handles multi-cookie headers cleanly.
- **Quick-switch shortcuts**: adds **Deck** (on Homepage) and **Home** (on StackyDeck desktop sidebar and mobile header) shortcut buttons placed immediately beside the language selector.

### Per-Container Image Updates & Navigation
- **Per-container update detection (`GET /api/containers/updates`)**: compares local image digests against remote registries (deduplicated, bounded concurrency, 10-minute auto-invalidated cache) with update count badges and per-row status pills (**Update available** / **Up to date**).
- **Single-container update (`POST /api/containers/:id/update`)**: updates an individual Compose service or standalone container via confirmation modal, protected by admin RBAC, system container guards, and concurrency locks.
- **Navigation refinement**: moves **Containers** out of the Administration group directly below **Apps** in the primary sidebar section (preserving admin-only visibility/RBAC).

### Internationalization & Dashboard Improvements
- **5-language support**: adds complete **Spanish (`es`)**, **Italian (`it`)**, and **German (`de`)** translations alongside English and French (`706 / 706` keys with full placeholder parity), browser locale auto-detection, compact 5-language selector (`EN`/`FR`/`ES`/`IT`/`DE`), and native language buttons in **Settings → My Account**.
- **Server IP address in Dashboard**: detects the VPS IPv4 from `/proc/1/net/fib_trie` (with NAT fallback) and displays a clickable copy-to-clipboard **IP** pill in the Dashboard host banner.
- **Accurate host APT system updates**: fixes false-positive and stale APT updates by honoring `NotAutomatic` / `ButAutomaticUpgrades` release policies (`experimental` / `*-backports`), Ubuntu `Phased-Update-Percentage`, exact Debian `dpkg` version comparison, multi-arch `(package, arch)` keying, `mtime`-based cache invalidation, and automatic refresh when opening the **Updates** tab.

### Pre-release Update Channel, Sign-in Polish & Fixes
- **Opt-in pre-release update channel**: adds `include_prereleases` (disabled by default) in **Settings → General → Updates**, channel-aware self-update targeting (`:X.Y.Z` vs `:latest`), and distinct amber `PRE` / `Pre-release` badges and tooltips across the UI.
- **Optional hostname on Deck sign-in screen**: adds `login_show_hostname` (disabled by default) in **Settings → General → Server & Identity** to display the server's display hostname in parentheses in the Deck login subtitle (`login_hostname` on `/api/auth/status`, hidden when disabled), plus cleaner login wording (`deck` / `apps`).
- **Apps launcher fix**: appends an atomic monotonic sequence suffix (`custom:<ms>-<seq>`) in `POST /api/apps` to prevent sub-millisecond `tile_key` collisions.

## [v0.7.15]
- **Test fix**: adds the missing `login_show_hostname` field to the two `UpdateSettingsPayload` initializers in `validates_settings_payload_properly` (`backend/src/settings.rs`), superseding the unbuilt `v0.7.14` tag.
- **Includes all `v0.7.14` features**: opt-in `login_show_hostname` setting (default `false`) in **Settings → General → Server & Identity** and displaying the hostname in parentheses in the Deck sign-in subtitle (`login_hostname` on `GET /api/auth/status`).

## [v0.7.14]
- **Optional hostname on the Deck sign-in screen**:
  - Adds a `login_show_hostname` setting (default `false`) in **Settings → General → Server & Identity**, exposed in `SettingsResponse` / `UpdateSettingsPayload` (`backend/src/settings.rs`).
  - Exposes `login_hostname` on `GET /api/auth/status` (`backend/src/auth.rs`) only when enabled and not in homepage mode, so the hostname is never leaked unauthenticated by default.
  - Displays the hostname in parentheses in the Deck login subtitle (`frontend/src/App.tsx`), updates all 5 locales (`en`, `fr`, `es`, `it`, `de`), and extends `settings_storage_mode_and_global_env_materialization` in `backend/src/integration_tests.rs`.

## [v0.7.13]
- **Shortcuts placed beside language selector (`frontend/src/App.tsx`)**: moves the **Deck** shortcut on the standalone Homepage header, and the **Home** shortcut in StackyDeck's desktop sidebar footer and mobile top bar, immediately to the right of `<LangToggle />` with matching compact styling.

## [v0.7.12]
- **Shortcut to standalone Homepage from StackyDeck (`Home`)**:
  - Exposes `homepage_url` on `GET /api/auth/status` when authenticated on the admin deck host and the standalone Homepage is enabled (resolving `https://` or `http://` based on SSL status, returning `null` when disabled, unauthenticated, or in homepage mode).
  - Renders a prominent **Home** shortcut button in both the desktop sidebar and mobile top bar (`frontend/src/App.tsx`) matching the style of the **Deck** shortcut on the homepage.
  - Updates all 5 locales (`en`, `fr`, `es`, `it`, `de`) with `shell.openHome` and `shell.tooltip.openHome`, and extends `standalone_homepage_settings_proxy_and_access_control` in `backend/src/integration_tests.rs`.

## [v0.7.11]
- **More prominent Homepage `Deck` shortcut (`frontend/src/App.tsx`)**: switches the icon to `SlidersHorizontal` + `ArrowUpRight`, styles it as a primary sky-blue button with an always-visible label, and moves it next to the brand header on the left.
- **Updated login dialog wording (all 5 locales)**: replaces `VPS` with `deck` in `shell.auth.loginSubtitle` and `applications` with `apps` in `homepage.loginSubtitle` across `en`, `fr`, `es`, `it`, and `de`.

## [v0.7.10]
- **Shared SSO session cookie between `deck.<base_domain>` and `home.<base_domain>`**:
  - Sets `Domain=<base_domain>` on the auth cookie during login/setup (and migrates existing logged-in host-only sessions automatically on `/api/auth/status`) whenever the standalone Homepage is enabled on a subdomain of `base_domain`.
  - Clears both host-only and shared-domain cookies on logout, and ignores empty/invalid legacy `stackydeck_token` cookies when scanning multi-cookie `Cookie:` headers (`extract_valid_token_and_claims`).
  - Adds unit test `shared_cookie_format_and_multi_cookie_extraction` (`auth.rs`) and extends `standalone_homepage_settings_proxy_and_access_control` (`integration_tests.rs`).

## [v0.7.9]
- **Strict API isolation on the standalone Homepage domain (`home.<base_domain>`)**: adds `enforce_homepage_host_isolation` middleware in `backend/src/auth.rs` / `backend/src/main.rs` returning `403 Forbidden` for all `/api/*` routes on the homepage host except `GET`/`HEAD /api/auth/status`, `GET`/`HEAD /api/homepage/apps`, `POST /api/auth/logout`, and (only when `homepage_require_auth` is enabled) `POST /api/auth/login` — even when presenting a valid superadmin cookie.
- **Shortcut link back to StackyDeck admin (`Deck`)**: resolves `homepage_deck_url` (`effective_admin_deck_url` in `backend/src/proxy.rs`), exposes it on `/api/auth/status` in homepage mode, and renders a **Deck** button in the standalone Homepage header bar (`frontend/src/App.tsx`).
- **Translations & tests**: updates all 5 locales (`en`, `fr`, `es`, `it`, `de`, `702 / 702` keys with full placeholder parity), adds unit test `homepage_api_allowlist_blocks_admin_and_control_routes`, and extends `standalone_homepage_settings_proxy_and_access_control`.

## [v0.7.8]
- **Fix sub-millisecond `tile_key` collision in `POST /api/apps`**: appends an atomic monotonic sequence suffix (`custom:<ms>-<seq>`) in `backend/src/apps.rs` so rapid custom app tile creations can never overwrite each other (caught by `standalone_homepage_settings_proxy_and_access_control`; supersedes unbuilt `v0.7.6` / `v0.7.7` tags).
- **Includes all `v0.7.6` features**: standalone Homepage on a dedicated domain (`home.<base_domain>`) with automatic Nginx proxy & Let's Encrypt SSL provisioning and optional auth toggle, plus per-container image update detection (`GET /api/containers/updates`) and single-container update (`POST /api/containers/:id/update`).

## [v0.7.7]
- **Test fix**: replaces `setup_and_login_superadmin` with existing helper `setup_superadmin` in `backend/src/integration_tests.rs` (superseding the unbuilt `v0.7.6` tag).
- **Includes all `v0.7.6` features**: standalone Homepage on a dedicated domain (`home.<base_domain>`) with automatic Nginx proxy & Let's Encrypt SSL provisioning and optional auth toggle, plus per-container image update detection (`GET /api/containers/updates`) and single-container update (`POST /api/containers/:id/update`).

## [v0.7.6]
- **Standalone Homepage on a dedicated domain (`home.<base_domain>`)**:
  - Adds opt-in **Standalone Homepage** settings in **Settings → General** (`homepage_enabled`, optional custom `homepage_domain` defaulting to `home.<base_domain>`, and `homepage_require_auth`).
  - Automatically creates/updates/removes the Nginx reverse proxy host (`home.<base_domain> -> stackydeck:3001`) and provisions Let's Encrypt SSL certificates in the background when an SSL email is configured.
  - Detects the homepage domain via `X-Forwarded-Host` / `Host` in `/api/auth/status` (`homepage_mode`, hiding admin defaults), serves a clean read-only app launcher without the admin sidebar via `GET /api/homepage/apps` (excluding hidden tiles, returning `404` when disabled and `401` when auth is required without a session).
- **Per-container image update check & single-container update (`Containers`)**:
  - Adds `GET /api/containers/updates` comparing local image IDs/digests with remote registry digests via `inspect_registry_image` (deduplicated, bounded concurrency, 10-minute cache auto-invalidated on updates).
  - Adds `POST /api/containers/:id/update` to update a single container (`docker compose pull <service> && up -d --no-deps <service>` for managed Compose services, or image pull + restart for standalone containers), protected by admin RBAC, system container blocking (`403`), and concurrency guards (`409`).
  - Displays **Check updates** button, update count badges, per-row status badges (**Update available** / **Up to date**), and a single-container update button & confirmation modal on both desktop and mobile views.
- **Translations & tests**: updates all 5 locales (`en`, `fr`, `es`, `it`, `de`, `700 / 700` keys with full placeholder parity), adds Rust unit tests (`docker_api.rs`, `auth.rs`, `settings.rs`) and integration tests (`integration_tests.rs`).

## [v0.7.5]
- **Fix stale & false-positive host APT updates (`backend/src/system_updates.rs`, `frontend/src/pages/Dashboard.tsx`)**:
  - Parses `NotAutomatic` / `ButAutomaticUpgrades` from `*_InRelease` / `*_Release` files so `experimental` is skipped and `*-backports` / `*-proposed` only apply to packages already installed from backports (`~bpo` / `backport`).
  - Respects Ubuntu `Phased-Update-Percentage` (< 100) so deferred phased updates are not counted as pending installable updates and are surfaced in the status note instead.
  - Fixes `dpkg_char_order` / `verrevcmp` to treat ASCII digits as `0` and guard digit index increments per Debian `dpkg/lib/dpkg/version.c`.
  - Keys installed packages and candidates by `(package_name, arch)` for proper multi-arch accuracy.
  - Auto-invalidates the 5-minute cache immediately whenever the `mtime` of `dpkg/status`, `apt/lists`, or `stackydeck-updates.txt` changes, and refreshes host updates when opening the **Updates** tab.
  - Adds Rust unit test `ignores_not_automatic_backports_and_phased_updates` and extends `dpkg` comparison edge-case assertions.
- **Move Containers menu out of Administration (`frontend/src/App.tsx`)**: places **Containers** directly below **Apps** in the primary navigation section while preserving the existing `isAdmin` visibility gate / RBAC.

## [v0.7.4]
- **Clearer pre-release update pill in sidebar & mobile header**: distinguishes available pre-release updates from stable releases in the bottom-left desktop sidebar and mobile top bar version pills using amber styling, a non-truncating `PRE` / `PRÉ` badge (`shrink-0`, truncating only the version text), and a `(Pre-release)` tooltip suffix.
- **Unified pre-release detection**: computes `latestIsPrerelease` (falling back to `isPrereleaseVersion(latest_version)`) and reuses it consistently across the update pill, top update banner badge, and manual update command.

## [v0.7.3]
- **Spanish (`es`), Italian (`it`), and German (`de`) translations**: adds complete dictionaries (`669 / 669` keys each) with full placeholder parity, browser language auto-detection, locale-aware date/uptime formatting (`es-ES`, `it-IT`, `de-DE`, day units `d`/`g`/`T`), a compact 5-language selector (`EN`/`FR`/`ES`/`IT`/`DE`) in the shell, native language buttons in **Settings → My Account**, and updated `i18n.test.ts` / `api.test.ts`.
- **Server IP address in Dashboard**: detects the VPS host IPv4 directly from `/proc/1/net/fib_trie` (preferring public IPv4 with zero external call on direct-IP VPS hosts, falling back to `api.ipify.org` / `icanhazip.com` when behind NAT), exposes `ip` on `HostInfo`, and displays a clickable copy-to-clipboard **IP** pill in the Dashboard host banner.
- **Tests**: adds Rust unit test `extracts_public_and_private_host_ips_from_fib_trie` in `backend/src/metrics.rs` and extends frontend i18n/formatting Vitest suites to all 5 locales.

## [v0.7.2]
- **Test fix**: adds the missing `include_prereleases` field to `UpdateSettingsPayload` test fixtures in `backend/src/settings.rs` (superseding the unbuilt `v0.7.1` tag).
- **Includes all `v0.7.1` features**: opt-in `include_prereleases` channel setting (disabled by default) in **Settings → General → Updates**, channel-aware self-update targeting (`:X.Y.Z` vs `:latest`), and visible amber **Pre-release** / **PRE** badges across StackyDeck when running a pre-release build.

## [v0.7.1]
- **Opt-in pre-release update channel in Settings**: adds a persisted `include_prereleases` option (disabled by default) in **Settings → General → Updates** so admins can choose to check and install GitHub patch pre-releases (`vX.Y.Z`, `Z > 0`). Toggling the option immediately clears the update cache and re-checks the active channel. `POST /api/system/update/apply` resolves the matching registry tag (`:X.Y.Z` for pre-releases, returning cleanly to `:latest` on stable releases) and persists `STACKYDECK_IMAGE` in `.env`.
- **Visible pre-release indicators across StackyDeck**: exposes `is_prerelease` on `AuthStatus` and `current_is_prerelease` / `latest_is_prerelease` / `include_prereleases` on `UpdateInfo`. Displays amber **Pre-release** / **PRE** badges in the sidebar/header brand logo, mobile top bar, desktop sidebar footer (for admins and standard users), update banner, update modal (showing the active channel and matching manual command), and Settings Updates card.
- **Tests & translations**: adds Rust unit tests (`update.rs`) and settings persistence integration test (`integration_tests.rs`), keeping full EN/FR parity (`663 / 663` keys), `0` missing tooltips, and balanced JSX.

## [v0.7.0]
- **VPS System Updates in Dashboard (`GET /api/system/host-updates`)**: adds a dedicated **Updates** tab showing available OS package updates tailored to the host distribution (**Debian/Ubuntu `apt`**, **RHEL/Rocky/Alma/Fedora `dnf`**, **Alpine `apk`**, **Arch/Manjaro `pacman`**, **openSUSE/SLES `zypper`**). Uses a pure-Rust APT scanner with exact `dpkg` version comparison, zero subprocesses, and 5-minute caching; supports security-only filtering, reboot-required detection, a copyable SSH update command, optional `/var/log/stackydeck-updates.txt` snapshots for non-APT distros in Docker, and read-only host mounts in `docker-compose.yml` (`/etc/os-release`, `/var/lib/dpkg`, `/var/lib/apt/lists`).
- **Pinned modal headers and footers**: keeps modal titles fixed at the top and validation/cancel buttons fixed at the bottom while only the body scrolls across all add/edit and action modals (**Apps**, **Nginx Proxy & SSL** ×3, **New/Edit Stack**, **Compose Up/Down options**, **Change Password**, **Update Info**, **Update All / Docker Prune**, and **Execution Output**).
- **Pre-release channel for patches & Release-only update checks**: updates `.github/workflows/docker.yml` so patch tags (`PATCH > 0` or `-` suffix) are published as **GitHub Pre-releases** (`:X.Y.Z` / `:prerelease`, without moving `:latest`), while minor/major tags (`PATCH == 0`) are published as full **GitHub Releases** (`:X.Y.0`, `:X.Y`, `:latest`). Reinforces `backend/src/update.rs` to explicitly ignore GitHub pre-releases and drafts (unit-tested).
- **Tests & translations**: adds Rust unit tests (`system_updates.rs`, `update.rs`) and RBAC check (`integration_tests.rs`), keeps full EN/FR parity (`654 / 654` keys), `0` missing tooltips, and balanced JSX.

## [v0.6.1]
- **Compose wizard default container name**: initializes each service's `container_name` to match its service name (including preset services), automatically keeps `container_name` in sync when renaming the service unless manually customized (`renameWizardService`), and ensures Nginx proxy target detection honors `container_name`.
- **Tests**: adds unit tests in `frontend/src/composeWizard.test.ts` covering defaulting, renaming, `depends_on` updates, custom `container_name` preservation, and generated YAML.

## [v0.6.0]
- **Update all containers (`POST /api/containers/update-all`)**: adds an **Update all** button and confirmation modal on the **Containers** page to pull the latest images and recreate/restart all running Compose stacks (`docker compose pull && docker compose up -d --remove-orphans`), plus pull and restart running standalone containers (with optional checkbox to also update and start stopped stacks). Always excludes protected StackyDeck system containers (`stackydeck`, `stackydeck-nginx`, `stackydeck-certbot`, `stackydeck-updater`) and displays full per-stack/container output in the execution modal.
- **Docker Prune (`POST /api/containers/prune`)**: adds a **Docker Prune** button and options modal powered directly by `bollard 0.18` (zero extra dependencies or Docker CLI bloat) to permanently remove stopped containers, unused images (all unused `-a` or dangling only), unused volumes (opt-in with danger warning), and unused networks, showing deleted counts, capped item lists, and total reclaimed disk space in the execution modal.
- **Shared Execution Output Modal for Nginx Proxy & SSL**: extracts `ExecutionOutputModal` as a reusable component and displays Certbot output for certificate issuance, renewal, and assistant SSL setup in the modal (matching Compose Stacks).
- **Consistent loading spinners across all pages**: introduces a reusable `LoadingSpinner` component and integrates it across **Containers**, **Nginx Proxy & SSL**, **Compose Stacks**, **Apps**, **Dashboard**, and **Settings**.
- **Separated protected domains in Nginx Proxy & SSL**: splits proxy hosts into **Application proxy hosts** (top) and **StackyDeck protected domains** (bottom, amber shield styling with explanatory note).
- **UFW default policies & explicit blocking rules in Dashboard**: parses `/etc/default/ufw` default policies (`incoming`/`outgoing`/`routed`), prioritizes `DENY`/`REJECT`/`LIMIT` rules before truncating, and displays a dedicated **Default policies** strip and **Blocking rules** section in **Dashboard → Security**.
- **Tests & translations**: adds Rust unit tests (`docker_api.rs`, `security.rs`) and RBAC/validation integration tests (`integration_tests.rs`), keeps full EN/FR parity (`617 / 617` keys), `0` missing tooltips, and balanced JSX.

## [v0.5.4]
- **Fix Compose Stack selection reset on browser tab switch**: fixes a stale closure inside the `visibilitychange` listener in `Stacks.tsx` that reset `selectedName` back to the first stack (discarding unsaved edits). Adds `resolveSelectedStackName` (`composeActions.ts` + unit test) and stops `down`/`restart` from reloading `compose.yaml`/`.env` over unsaved editor changes.
- **Tabbed navigation in Dashboard and Settings**:
  - **Dashboard**: keeps the host banner permanently visible and groups content into **Overview** (KPIs + charts), **Containers** (active user & protected system containers with running count badge), and **Security** (Fail2ban & UFW stats with active ban count badge, or clean unavailable/mount-hint notice).
  - **Settings**: adds admin tabs **General**, **Storage & .env** (sharing the same Save form with zero state loss across tabs), **Users** (with account count badge), and **My Account** (standard users continue seeing only **My Account** without a tab bar).
- **WebSockets unchecked by default in Nginx Proxy & SSL assistants**: changes the default to `false` in the Proxy Host modal, unproxied container assistant, New Stack auto-proxy section, and API fallbacks in `proxy.rs` / `stacks.rs` (StackyDeck's own bootstrapped admin host keeps `websockets = 1`).
- **Include networks on newly added Compose wizard services**: sets `attachProxyNet: true` in `createEmptyService` so newly added services emit `networks: [default, stackydeck-net]` (plus any custom `extraNetworks` inherited from existing services in the stack). Adds a unit test in `composeWizard.test.ts`.
- **Translations & static checks**: keeps full EN/FR parity (`566 / 566` keys), `0` missing tooltips, and balanced JSX.

## [v0.5.3]
- **Auto-refreshing Compose live logs (10s default, configurable)**: replaces the lingering WebSocket stream on the **Live logs** tab with a lightweight, visibility-aware polling endpoint (`GET /api/stacks/:name/logs?tail=200`, keeping the WebSocket route for backward compatibility). Adds a persisted `stack_logs_refresh_secs` setting (`0` for manual, or `2–300` seconds, default `10`) editable both in **Settings → Metrics & Storage** and directly from the **Live logs** toolbar (status badge, last updated timestamp, interval selector, Pause/Resume, and manual Refresh). Auto-scroll preserves your position when scrolled up.
- **Reordered Compose Stack action buttons & command tooltips**: moves **Stop (Down)** between **Deploy (Up)** and **Update** (`Deploy (Up)` → `Stop (Down)` → `Update` → `Restart` → `Save` → `Delete`) and includes the exact Docker Compose command in every button tooltip (`up`, `down`, `update`, `restart`, `delete`, and the options modal **Run Up / Run Down** button).
- **Tests & translations**: updates backend unit/integration tests (`settings.rs`, `integration_tests.rs`) and frontend tests (`composeActions.test.ts`), keeping full EN/FR parity (`551 / 551` keys) and 100% tooltip coverage.

## [v0.5.2]
- **Configurable `docker compose up` and `down` options**: replaces the plain Up/Down buttons in Compose Stacks with split buttons (**Deploy (Up)** / **Stop (Down)**) offering one-click default execution plus a dropdown chevron opening an options modal with live command preview:
  - **Up options**: `--remove-orphans` (default on), `--force-recreate`, `--no-recreate` (mutually exclusive with `--force-recreate`), `--build`, and `--pull always`.
  - **Down options**: `--remove-orphans` (default on), `--volumes` (with danger highlight), and `--rmi` (`none` / `local` / `all`).
  - Backend validation in `backend/src/stacks.rs` returns the formatted `command` and remains backward-compatible with payloads without `options`.
- **Execution Output Modal**: displays all Compose stack execution results (`up`, `down`, `restart`, `update`, **Create & Deploy**, and **Save & Redeploy**) in a dedicated modal showing live running state, executed command, scrollable dark terminal output, status badge (`Running` / `Completed` / `Failed`), copy-to-clipboard button, and close button (`Escape`/backdrop click once finished). Keeps a dismissible inline banner for short non-execution notifications (`Save`, `Delete`, create without deploy, load errors).
- **Tests & translations**: adds unit tests in `backend/src/stacks.rs` and `frontend/src/composeActions.test.ts` plus full EN/FR translations and 100% tooltip coverage (`533 / 533` i18n keys).

## [v0.5.1]
- **Test fix**: fixes the offline fallback assertion in `dashboardIcons.test.ts` to match `collectCandidateSlugs`'s minimum length rule (`firstPart.length >= 3`), superseding the unbuilt `v0.5.0` tag.
- **Includes all `v0.5.0` features**:
  - **Light, Dark, and Automatic theme modes**: zero-FOUC selector (`Light`, `Dark`, `Auto`) on login/setup, mobile header, desktop sidebar footer, and **Settings → My Account & Password**, with CSS custom-property slate tokens, light-mode contrast overrides, and theme-aware Recharts charts.
  - **Automated test suite (Rust + Vitest)**: 44+ Rust unit & full-router HTTP integration tests and 6 Vitest frontend test suites run automatically during CI / Docker builds with zero runtime image bloat.
  - **Compose Stack wizard UID/GID defaults & optional host user**: pre-populates `TZ=${TZ}`, `PUID=${PUID}`, and `PGID=${PGID}` in new services and all presets, and adds an optional **Run as host user (`user: "${UID}:${GID}"`)** checkbox (unchecked by default) with `POST /api/stacks/parse-wizard` round-trip support.
  - **Clickable StackyDeck branding**: clicking the StackyDeck logo or title in the header/sidebar returns to the Dashboard.

## [v0.5.0]
- **Light, Dark, and Automatic theme modes**: adds a zero-FOUC theme selector (`Light`, `Dark`, `Auto` following the OS `prefers-color-scheme`) in the login/setup screen, mobile header, desktop sidebar footer, and **Settings → My Account & Password**, backed by CSS custom-property slate tokens, light-mode contrast overrides, and theme-aware Recharts charts.
- **Automated test suite (Rust + Vitest)**: adds 44+ Rust unit and full-router HTTP integration tests (auth lifecycle, RBAC boundaries, Compose stacks & system protection, storage mode & `global.env`, Nginx proxy hosts, Apps launcher XSS validation) and 6 Vitest frontend test suites (i18n parity & placeholders, formatting helpers, Dashboard Icons resolution, Compose wizard generation & port extraction, 100% tooltip coverage scanner, and theme helpers), all executed in CI / Docker builds with zero runtime image bloat.
- **Compose Stack wizard UID/GID defaults & optional host user**: pre-populates `TZ=${TZ}`, `PUID=${PUID}`, and `PGID=${PGID}` in new services and all presets, and adds an optional **Run as host user (`user: "${UID}:${GID}"`)** checkbox (unchecked by default for images that initialize as `root`) with full `POST /api/stacks/parse-wizard` round-trip support.
- **Clickable StackyDeck branding**: makes the StackyDeck logo and title in the header/sidebar return directly to the Dashboard.

## [v0.4.5]
- **Edit existing Compose stacks with the guided wizard**: adds `POST /api/stacks/parse-wizard` (powered by `serde_yaml`) and an **Edit with wizard** button in Compose Stacks to visually modify services, `container_name`, image, restart policy, command, ports (short & long syntax), volumes (short, long & `:ro`/`:rw`), environment variables (list & map), `depends_on`, and networks (`stackydeck-net` + custom networks) while automatically preserving advanced YAML fields (`healthcheck`, `logging`, `labels`, `build`, conditional `depends_on`, named volumes, custom networks) without duplicating keys.
- **Visible Compose stack execution status**: adds colored status dots and localized status pills (`Running`, `Partial`, `Stopped`, `Inactive` with `running/total` counts) directly on the stack buttons and selected stack header, plus lightweight `visibilitychange` status refreshes that never overwrite unsaved edits.
- **Tooltips on all buttons and links**: adds localized `title` tooltips across every `<button>` and `<a>` in the application (100% coverage across all views and modals).
- **Compact `.env` usage guide**: adds a 3-point guide card in the `.env` tab (defining variables, referencing `${VAR}` / `${VAR:-default}`, and global `.env` override priority) plus a concise one-line tip under `compose.yaml` and modal `.env` editors.

## [v0.4.4]
- **Selectable storage mode in Settings (`STACKS_DIR` unified vs separated)**: adds a 2-option selector under **Directories & Storage Paths**, defaulting to **Unified (`STACKS_DIR`)** (single directory for Compose files and stack data, omitting `CONFIGS_DIR` and `DATA_DIR` from generated `global.env` defaults) while letting admins switch to **Separated (`CONFIGS_DIR` & `DATA_DIR`)** with quick presets and automatic directory creation. Preserves backward compatibility for existing databases that already configured `configs_dir` or `data_dir`.
- **Harmonized Compose Stacks & Nginx Proxy & SSL pages**: adds a matching header (icon, title, subtitle, Refresh + primary sky button) to **Compose Stacks**, removes the extra inline YAML and `docker run` buttons next to **New stack** (and in the empty state), moves feedback banners full-width under the header, adds a border to the Restart button, and aligns primary CTA and Proxy & SSL Assistant accents to `sky`.
- **Standalone Change Password modal on first login**: restores the dedicated Change Password modal (`KeyRound`, double password input with visibility toggle, auto-close on success) and wires the `must_change_password` warning banner button to open it directly while keeping the inline password change form inside Settings.

## [v0.4.3]
- **Full rename from VpsDeck to StackyDeck**: renames the project, Rust binary (`stackydeck`), containers (`stackydeck`, `stackydeck-nginx`, `stackydeck-certbot`, `stackydeck-updater`), Docker network (`stackydeck-net`), data volume (`stackydeck_data`), database (`stackydeck.db`), environment variables (`STACKYDECK_*`), default install path (`/opt/stackydeck`), GHCR image (`ghcr.io/abobier/stackydeck`), frontend branding, docs, and GitHub repository (`abobier/stackydeck`).

## [v0.4.2]
- **Immutable `superadmin` role**: assigns the `superadmin` (Super Administrator) role to the account created during installation, initial setup, or CLI reset (and automatically promotes the initial admin account on existing SQLite databases via an idempotent migration). The `superadmin` account cannot be deleted, cannot have its role changed, cannot be created/assigned via the API, and cannot have its password modified by regular `admin` accounts. Displayed with a locked purple **Super Administrator** badge in Settings and sidebar.

## [v0.4.1]
- **Dashboard Icons integration (`homarr-labs/dashboard-icons`)**: automatically resolves app tile icons by name/stack/domain via jsDelivr CDN (`metadata.json` + optimized `.webp`, dark-background `-light` variants when available, zero VPS RAM/CPU/disk overhead), with a live catalog search picker and **Auto (by name)** toggle in the Apps customization modal.
- **Sidebar grouping & new Apps icon**: separates **Dashboard** and **Apps** from the **Administration** section (Stacks Compose, Containers, Nginx Proxy & SSL) in the left sidebar and replaces `LayoutGrid` with `AppWindow`.
- **Auto-detected exposed Compose ports for proxy setup**: parses `ports:` (short and long syntax) and `expose:` from YAML, Guided Wizard, and `docker run` conversion to pre-fill the default Nginx proxy port, displaying a dropdown selector (with custom port option) when multiple ports are detected.

## [v0.4.0]
- **Multi-user accounts & Role-Based Access Control (RBAC)**: adds `admin` and `user` roles backed by SQLite (with idempotent migration defaulting existing accounts to `admin`) and strict server-side middleware enforcement (`require_auth` vs `require_admin`). Administrators have full access including user/role creation, password resets, account deletion (with last-admin and self-delete protection), and VpsDeck updates. Standard users can view the Dashboard, launch apps from the Applications page (read-only), and change their own password in Settings (no access to stacks, containers management, proxy, global settings, users, or VpsDeck updates).
- **Inline per-user password change in Settings**: moves password change out of the global modal/sidebar buttons directly into Settings under **My Account & Password**, available to every signed-in user for their own account.
- **Applications Launcher page (`Apps`)**: adds a responsive tile grid automatically discovering installed Compose stacks and Nginx Proxy/SSL hosts (plus optional custom tiles), with customizable display names, descriptions, categories, sort order, linked Nginx SSL/HTTP URLs, built-in Lucide icons or uploaded/resized images (`PNG`/`JPEG`/`WEBP`/`GIF` data URIs, SVG rejected for XSS safety), favicon shortcut, accent colors, search/category filtering, hidden tiles toggle, and live container status indicators.
- **Dashboard Fail2ban & Firewall (UFW) intrusion statistics**: adds optional read-only host mounts (`/var/log`, `/var/lib/fail2ban`, `/etc/ufw`) and `GET /api/security/stats` (zero new Rust dependencies, zero subprocesses, 30s memory cache, bounded 512 KB log tails) displaying Fail2ban active/24h/total bans, failed attempts, jails, recent bans, and UFW active rules, 24h blocked packets, top targeted ports/IPs, and recent blocks when available on the host.

## [v0.3.3]
- **Configurable storage directories**: configure `STACKS_DIR`, `CONFIGS_DIR`, and `DATA_DIR` from Settings with quick presets (separate `/opt/stacks`, `/opt/configs`, `/opt/data` or grouped under the mounted root), automatic mount-boundary warning, dynamic `VPSDECK_STACKS_DIR` volume bind-mount in `docker-compose.yml`, and interactive setup in `install.sh`.
- **Global `.env` variables with auto-detected defaults**: auto-detects `TZ`, `PUID`, `PGID`, `UID`, `GID`, directory paths, and `BASE_DOMAIN`; lets you edit/override shared variables in Settings (materialized with `chmod 600` as `global.env`); automatically injects `--env-file global.env` (with stack-level `.env` taking priority) on every `docker-compose` command and live logs stream. New Compose wizard presets now default to `${TZ}`.
- **Force redirect to login on HTTP `401`**: automatically clears session state, closes open modals, and returns to the login screen whenever any protected API request returns HTTP `401` (`Authentication required.` / `Not authenticated.`).
- **App-wide automatic update checks**: runs the lightweight 5-minute visible-tab update check and `visibilitychange` check across all authenticated pages, not only the Dashboard.
- **Test fix**: adds missing `configs_dir` and `data_root_dir` fields to `Config` test fixtures in `auth.rs` and `docker_api.rs` (superseding the unbuilt `v0.3.2` tag).

## [v0.3.1]
- **Real VPS hostname detection & customizable server name**: queries Docker daemon (`info.name` / `info.operating_system`) instead of `sysinfo`'s container-local hostname so the Dashboard shows the real VPS hostname and OS rather than the Docker container ID (e.g. `d720904882a8`).
- **Settings & Configuration page**: adds a dedicated responsive Settings page accessible via a gear icon in the bottom-left sidebar footer (and mobile top bar) to configure display hostname, default base domain, default Let's Encrypt email, SQLite metrics retention, language, password, and updates.
- **Revert minimized Compose YAML**: restores the full `compose.yaml` editor by default in Compose Stacks.

## [v0.3.0]
- **Smartphone & tablet responsive UI**:
  - **Mobile bottom navigation bar** (`< md`) with sticky top header and safe-area inset support (`viewport-fit=cover` / `pb-safe`), keeping desktop/tablet sidebar pinned (`md:w-56 lg:w-60 md:h-screen`).
  - **Responsive Dashboard**: 2×2 KPI card grid on smartphones & tablets, compact charts (`h-48 sm:h-60`), and dedicated mobile card layouts for active user and protected VpsDeck system containers.
  - **Responsive Containers**: touch-friendly card list on `< lg` with larger action buttons, plus full-screen mobile **Logs** and **Interactive Terminal (`xterm.js`)** modals that automatically re-fit on `visualViewport` resize (virtual keyboard open/close).
  - **Responsive Compose Stacks & Wizard**: horizontal scrollable stack pill strip on `< lg`, full-viewport mobile creation wizard with wrapping form rows, and mobile-friendly live logs height.
  - **Responsive Nginx Proxy & SSL**: touch-friendly Proxy Host card list on `< lg`, full-width mobile Assistant button, and scrollable modals on small screens.
- **PWA home-screen install support**: adds `manifest.webmanifest`, `theme-color`, and Apple mobile web app meta tags so VpsDeck can be installed cleanly on smartphones and tablets.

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
