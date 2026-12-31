#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# StackyDeck — Easy install and update script
# Only ports 22, 80, and 443 are required: the admin UI is automatically routed
# through Nginx on https://deck.<your-domain> with Let's Encrypt SSL.
#
# Usage:
#   ./install.sh                  Interactive install (prebuilt GHCR image)
#   ./install.sh -y               Non-interactive install (requires STACKYDECK_ADMIN_EMAIL)
#   ./install.sh --reconfigure    Reconfigure domain/email/SSL (.env) and restart
#   ./install.sh --reset-password Reset the admin account and generate a new password
#   ./install.sh --setup-fail2ban Configure Fail2ban filter & jail (DOCKER-USER) for proxy hosts
#   ./install.sh --update         Update StackyDeck (git pull + docker compose pull)
#   ./install.sh --build          Force local build from source
# ==============================================================================

REPO_URL="${STACKYDECK_REPO_URL:-https://github.com/abobier/stackydeck.git}"
INSTALL_DIR="${STACKYDECK_INSTALL_DIR:-/opt/stackydeck}"
STACKS_DIR="${STACKYDECK_STACKS_DIR:-/opt/stacks}"
AUTO_YES=false
UPDATE_ONLY=false
RECONFIGURE=false
LOCAL_BUILD=false
RESET_PASSWORD=false
SETUP_FAIL2BAN=false

for arg in "$@"; do
  case "$arg" in
    -y|--yes) AUTO_YES=true ;;
    --update) UPDATE_ONLY=true ;;
    --reconfigure) RECONFIGURE=true ;;
    --reset-password) RESET_PASSWORD=true ;;
    --setup-fail2ban) SETUP_FAIL2BAN=true ;;
    --build) LOCAL_BUILD=true ;;
    -h|--help)
      echo "Usage: $0 [-y|--yes] [--reconfigure] [--reset-password] [--setup-fail2ban] [--update] [--build]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

# Colors
BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
err()   { echo -e "${RED}[ERROR]${NC} $*" >&2; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    err "This script must be run as root or with sudo available."
    exit 1
  fi
fi

set_env_var() {
  local key="$1"
  local val="$2"
  local file=".env"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$file"
  else
    echo "${key}=${val}" >> "$file"
  fi
}

is_valid_email() {
  local email="$1"
  [[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]
}

generate_password() {
  dd if=/dev/urandom bs=64 count=1 2>/dev/null | base64 | tr -dc 'A-Za-z0-9' | cut -c1-20
}

echo -e "${BOLD}${BLUE}"
echo "=========================================="
echo "     StackyDeck — Install / Update Tool      "
echo "=========================================="
echo -e "${NC}"

# 1. Check / install Docker & Docker Compose v2
if ! command -v docker >/dev/null 2>&1; then
  warn "Docker is not installed."
  if [ "$AUTO_YES" = true ]; then
    REPLY="y"
  else
    read -r -p "Install Docker Engine + Compose v2 now? [Y/n] " REPLY
    REPLY="${REPLY:-y}"
  fi
  if [[ "$REPLY" =~ ^[yYoO]$ ]]; then
    info "Installing Docker from the official repository..."
    $SUDO apt-get update
    $SUDO apt-get install -y ca-certificates curl
    $SUDO install -m 0755 -d /etc/apt/keyrings
    . /etc/os-release
    $SUDO curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
    $SUDO chmod a+r /etc/apt/keyrings/docker.asc
    $SUDO tee /etc/apt/sources.list.d/docker.sources > /dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/${ID}
Suites: ${VERSION_CODENAME}
Components: stable
Signed-By: /etc/apt/keyrings/docker.asc
EOF
    $SUDO apt-get update
    $SUDO apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    if [ -n "${SUDO_USER:-}" ] || [ "$(id -u)" -ne 0 ]; then
      TARGET_USER="${SUDO_USER:-$USER}"
      $SUDO usermod -aG docker "$TARGET_USER" || true
    fi
    ok "Docker installed."
  else
    err "Docker is required to run StackyDeck."
    exit 1
  fi
fi

DOCKER_CMD="docker"
if ! docker info >/dev/null 2>&1; then
  if $SUDO docker info >/dev/null 2>&1; then
    DOCKER_CMD="$SUDO docker"
  else
    err "Unable to reach the Docker daemon. Make sure the docker service is running."
    exit 1
  fi
fi

if ! $DOCKER_CMD compose version >/dev/null 2>&1; then
  err "'docker compose' plugin (v2) not found. Please install docker-compose-plugin."
  exit 1
fi
ok "Docker and Docker Compose v2 detected."

# 2. Resolve project directory (current repo if already cloned, else /opt/stackydeck)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/docker-compose.yml" ] && [ -f "$SCRIPT_DIR/Dockerfile" ] && [ -d "$SCRIPT_DIR/backend" ]; then
  PROJECT_DIR="$SCRIPT_DIR"
  info "Running from existing repository: $PROJECT_DIR"
else
  PROJECT_DIR="$INSTALL_DIR"
  if [ ! -d "$PROJECT_DIR/.git" ]; then
    info "Preparing $PROJECT_DIR..."
    $SUDO mkdir -p "$PROJECT_DIR"
    $SUDO chown -R "$(id -u):$(id -g)" "$PROJECT_DIR"
    info "Cloning repository $REPO_URL..."
    git clone "$REPO_URL" "$PROJECT_DIR"
  fi
fi

cd "$PROJECT_DIR"

# 3. Create Compose stacks directory (/opt/stacks or value from .env)
if [ -f ".env" ] && [ -z "${STACKYDECK_STACKS_DIR:-}" ]; then
  EXISTING_STACKS_DIR_INIT="$(grep '^STACKYDECK_STACKS_DIR=' .env 2>/dev/null | cut -d= -f2- || true)"
  [ -n "$EXISTING_STACKS_DIR_INIT" ] && STACKS_DIR="$EXISTING_STACKS_DIR_INIT"
fi
if [ ! -d "$STACKS_DIR" ]; then
  info "Creating stacks directory: $STACKS_DIR"
  $SUDO mkdir -p "$STACKS_DIR"
  $SUDO chown -R "$(id -u):$(id -g)" "$STACKS_DIR"
fi
ok "Stacks directory ready: $STACKS_DIR"

ensure_nginx_log_dir() {
  $SUDO mkdir -p /var/log/stackydeck-nginx
  $SUDO chmod 755 /var/log/stackydeck-nginx
  if [ ! -f /var/log/stackydeck-nginx/fail2ban-access.log ]; then
    $SUDO touch /var/log/stackydeck-nginx/fail2ban-access.log
    $SUDO chmod 644 /var/log/stackydeck-nginx/fail2ban-access.log
  fi
  if [ -d /etc/logrotate.d ]; then
    $SUDO tee /etc/logrotate.d/stackydeck-nginx >/dev/null <<'EOF'
/var/log/stackydeck-nginx/*.log {
    daily
    rotate 14
    maxsize 50M
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
    create 0644 root root
}
EOF
  fi
  ok "Nginx log directory ready: /var/log/stackydeck-nginx"
}

setup_fail2ban() {
  ensure_nginx_log_dir

  if ! command -v fail2ban-client >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      if [ "$AUTO_YES" = true ]; then
        REPLY="y"
      else
        read -r -p "Fail2ban is not installed. Install it now via apt? [Y/n] " REPLY
        REPLY="${REPLY:-y}"
      fi
      if [[ "$REPLY" =~ ^[yYoO]$ ]]; then
        info "Installing fail2ban..."
        $SUDO apt-get update
        $SUDO apt-get install -y fail2ban
      else
        err "Fail2ban is required to continue."
        exit 1
      fi
    else
      err "fail2ban-client not found and apt-get is unavailable. Please install fail2ban manually."
      exit 1
    fi
  fi

  info "Writing Fail2ban filter /etc/fail2ban/filter.d/stackydeck-proxy.conf..."
  $SUDO mkdir -p /etc/fail2ban/filter.d /etc/fail2ban/jail.d
  $SUDO tee /etc/fail2ban/filter.d/stackydeck-proxy.conf >/dev/null <<'EOF'
[Definition]
# Match HTTP & WebDAV auth failures (401, 403) logged by stackydeck-nginx
failregex = ^<HOST> - [^[]*\[[^\]]+\] "(?:GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|PROPFIND|PROPPATCH|MKCOL|COPY|MOVE|LOCK|UNLOCK) [^"]*" (?:401|403) \d+
ignoreregex =
EOF

  info "Writing Fail2ban jail /etc/fail2ban/jail.d/stackydeck-proxy.local..."
  $SUDO tee /etc/fail2ban/jail.d/stackydeck-proxy.local >/dev/null <<'EOF'
[stackydeck-proxy]
enabled   = true
port      = http,https
filter    = stackydeck-proxy
logpath   = /var/log/stackydeck-nginx/fail2ban-access.log
backend   = auto
maxretry  = 10
findtime  = 10m
bantime   = 1h
banaction = iptables-multiport
chain     = DOCKER-USER
ignoreip  = 127.0.0.1/8 ::1 172.16.0.0/12 10.0.0.0/8 192.168.0.0/16
EOF

  if command -v systemctl >/dev/null 2>&1; then
    info "Enabling and restarting fail2ban..."
    $SUDO systemctl enable --now fail2ban
    $SUDO systemctl restart fail2ban
    for _ in $(seq 1 10); do
      [ -S /var/run/fail2ban/fail2ban.sock ] && break
      sleep 0.5
    done
  else
    warn "systemctl not found; please restart fail2ban manually."
  fi

  $SUDO fail2ban-client status stackydeck-proxy || true

  NGINX_MOUNTS="$($DOCKER_CMD inspect stackydeck-nginx --format '{{range .Mounts}}{{.Source}} {{end}}' 2>/dev/null || true)"
  if ! echo "$NGINX_MOUNTS" | grep -q "/var/log/stackydeck-nginx"; then
    warn "stackydeck-nginx does not yet mount /var/log/stackydeck-nginx."
    warn "Run './install.sh --update' to recreate stackydeck-nginx with the host log volume."
  fi

  ok "Fail2ban configured for StackyDeck proxy hosts (chain: DOCKER-USER)."
}

deploy_stack() {
  ensure_nginx_log_dir
  if [ "$LOCAL_BUILD" = true ]; then
    info "Building StackyDeck image locally (React + Rust)..."
    $DOCKER_CMD compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
  else
    info "Pulling prebuilt image (ghcr.io/abobier/stackydeck:latest)..."
    if $DOCKER_CMD compose pull; then
      $DOCKER_CMD compose up -d
    else
      warn "Failed to pull GHCR image (CI build may still be running) — falling back to local build..."
      $DOCKER_CMD compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
    fi
  fi
}

# 4. Update-only mode
if [ "$UPDATE_ONLY" = true ]; then
  if [ -d "$PROJECT_DIR/.git" ]; then
    info "Updating repository (git pull)..."
    git pull --ff-only
  fi
  ensure_nginx_log_dir
  deploy_stack
  $DOCKER_CMD image prune -f >/dev/null 2>&1 || true
  ok "StackyDeck updated successfully!"
  exit 0
fi

# 4a. Fail2ban setup mode
if [ "$SETUP_FAIL2BAN" = true ]; then
  setup_fail2ban
  exit 0
fi

# 4b. Reset admin password mode
verify_local_login() {
  local email="$1"
  local password="$2"
  curl -fsS --max-time 5 \
    -X POST \
    -H 'Content-Type: application/json' \
    -d "{\"username\":\"${email}\",\"password\":\"${password}\"}" \
    http://127.0.0.1:3001/api/auth/login >/dev/null 2>&1
}

if [ "$RESET_PASSWORD" = true ]; then
  [ ! -f ".env" ] && cp .env.example .env
  ADMIN_DOMAIN="$(grep '^STACKYDECK_ADMIN_DOMAIN=' .env 2>/dev/null | cut -d= -f2- || true)"
  ADMIN_EMAIL="$(grep '^STACKYDECK_ADMIN_EMAIL=' .env 2>/dev/null | cut -d= -f2- || true)"
  ADMIN_EMAIL="$(echo "${STACKYDECK_ADMIN_EMAIL:-$ADMIN_EMAIL}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"

  if ! is_valid_email "$ADMIN_EMAIL"; then
    if [ "$AUTO_YES" = true ]; then
      err "Please provide a valid email via STACKYDECK_ADMIN_EMAIL=you@example.com ./install.sh --reset-password -y"
      exit 1
    fi
    while true; do
      read -r -p "Admin email address : " CANDIDATE_EMAIL
      CANDIDATE_EMAIL="$(echo "$CANDIDATE_EMAIL" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
      if is_valid_email "$CANDIDATE_EMAIL"; then
        ADMIN_EMAIL="$CANDIDATE_EMAIL"
        break
      fi
      warn "Invalid email address (e.g. you@example.com)."
    done
  fi

  NEW_PASSWORD="$(generate_password)"
  set_env_var "STACKYDECK_ADMIN_EMAIL" "$ADMIN_EMAIL"
  set_env_var "STACKYDECK_ADMIN_PASSWORD" "$NEW_PASSWORD"
  set_env_var "STACKYDECK_COOKIE_SECURE" "false"
  chmod 600 .env

  info "Ensuring stackydeck container is running..."
  $DOCKER_CMD compose up -d stackydeck >/dev/null
  info "Resetting admin account inside SQLite database..."
  $DOCKER_CMD compose exec -T stackydeck /usr/local/bin/stackydeck reset-admin "$ADMIN_EMAIL" "$NEW_PASSWORD"

  if verify_local_login "$ADMIN_EMAIL" "$NEW_PASSWORD"; then
    ok "Admin credentials reset and verified!"
  else
    warn "Admin account reset, waiting for API check failed (verify container logs: $DOCKER_CMD compose logs stackydeck)."
  fi

  echo -e "${BOLD}"
  echo "------------------------------------------"
  echo "  New StackyDeck Credentials"
  echo "------------------------------------------"
  echo -e "${NC}"
  [ -n "${ADMIN_DOMAIN:-}" ] && echo -e "Admin UI         : ${GREEN}https://${ADMIN_DOMAIN}${NC}"
  echo -e "Username (email) : ${GREEN}${ADMIN_EMAIL}${NC}"
  echo -e "New password     : ${GREEN}${NEW_PASSWORD}${NC}"
  echo "  (Please change it after signing in to StackyDeck!)"
  echo ""
  exit 0
fi

# 5. Check whether ports 80/443 are already occupied (excluding stackydeck-nginx)
if command -v ss >/dev/null 2>&1; then
  for port in 80 443; do
    if ss -tlnH "sport = :$port" 2>/dev/null | grep -q . && ! $DOCKER_CMD ps --format '{{.Names}}' | grep -q '^stackydeck-nginx$'; then
      warn "Port $port appears to be already in use on this server. Stop any conflicting service (e.g. host nginx/apache) if stackydeck-nginx fails to start."
    fi
  done
fi

SERVER_IP="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
DASHED_IP="${SERVER_IP//./-}"
DEFAULT_ADMIN_DOMAIN="deck.${DASHED_IP}.sslip.io"

# 6. Configure .env (ports 22, 80, and 443 only — default SSL + email admin account)
GENERATED_PASSWORD=false
ADMIN_PASSWORD=""
if [ ! -f ".env" ] || [ "$RECONFIGURE" = true ]; then
  [ ! -f ".env" ] && cp .env.example .env

  EXISTING_TZ="$(grep '^TZ=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_STACKS_DIR="$(grep '^STACKYDECK_STACKS_DIR=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_PUID="$(grep '^PUID=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_PGID="$(grep '^PGID=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_DOMAIN="$(grep '^STACKYDECK_ADMIN_DOMAIN=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_EMAIL="$(grep '^STACKYDECK_ADMIN_EMAIL=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_PASSWORD="$(grep '^STACKYDECK_ADMIN_PASSWORD=' .env 2>/dev/null | cut -d= -f2- || true)"

  DETECTED_TZ=""
  if [ -f /etc/timezone ]; then
    DETECTED_TZ="$(head -n1 /etc/timezone | tr -d '[:space:]')"
  fi
  if [ -n "${SUDO_USER:-}" ]; then
    HOST_UID="$(id -u "$SUDO_USER" 2>/dev/null || id -u)"
    HOST_GID="$(id -g "$SUDO_USER" 2>/dev/null || id -g)"
  else
    HOST_UID="$(id -u)"
    HOST_GID="$(id -g)"
  fi
  if [ "$HOST_UID" = "0" ]; then
    HOST_UID="1000"
    HOST_GID="1000"
  fi

  TZ_VAL="${TZ:-${EXISTING_TZ:-${DETECTED_TZ:-UTC}}}"
  STACKS_DIR_VAL="${STACKYDECK_STACKS_DIR:-${EXISTING_STACKS_DIR:-$STACKS_DIR}}"
  PUID_VAL="${PUID:-${EXISTING_PUID:-$HOST_UID}}"
  PGID_VAL="${PGID:-${EXISTING_PGID:-$HOST_GID}}"
  ADMIN_DOMAIN="${EXISTING_DOMAIN:-$DEFAULT_ADMIN_DOMAIN}"
  ADMIN_EMAIL="${STACKYDECK_ADMIN_EMAIL:-$EXISTING_EMAIL}"
  ADMIN_PASSWORD="$EXISTING_PASSWORD"

  if [ "$AUTO_YES" = false ]; then
    read -r -p "Timezone [${TZ_VAL}] : " INPUT_TZ
    TZ_VAL="${INPUT_TZ:-$TZ_VAL}"

    read -r -p "Stacks directory [${STACKS_DIR_VAL}] : " INPUT_STACKS_DIR
    STACKS_DIR_VAL="${INPUT_STACKS_DIR:-$STACKS_DIR_VAL}"
    STACKS_DIR_VAL="${STACKS_DIR_VAL%/}"
    [ -z "$STACKS_DIR_VAL" ] && STACKS_DIR_VAL="/opt/stacks"

    echo ""
    echo "Web SSL access setup (ports 80/443 only, port 3001 kept internal):"
    echo "  - Enter your root domain (e.g. example.com -> becomes deck.example.com)"
    echo "  - Or a full subdomain (e.g. deck.example.com)"
    echo "  - Or press Enter to use ${ADMIN_DOMAIN}"
    read -r -p "Admin UI domain [${ADMIN_DOMAIN}] : " INPUT_DOMAIN

    if [ -n "${INPUT_DOMAIN}" ]; then
      CLEAN_DOMAIN="$(echo "$INPUT_DOMAIN" | sed -E 's|^https?://||; s|/.*$||' | tr '[:upper:]' '[:lower:]')"
      DOT_COUNT="$(echo "$CLEAN_DOMAIN" | awk -F'.' '{print NF-1}')"
      if [ "$DOT_COUNT" -eq 1 ]; then
        ADMIN_DOMAIN="deck.${CLEAN_DOMAIN}"
        info "Admin subdomain set to: ${ADMIN_DOMAIN}"
      else
        ADMIN_DOMAIN="$CLEAN_DOMAIN"
      fi
    fi

    echo ""
    while true; do
      if [ -n "$ADMIN_EMAIL" ]; then
        read -r -p "Email address (Let's Encrypt SSL + default admin login) [${ADMIN_EMAIL}] : " INPUT_EMAIL
        CANDIDATE_EMAIL="${INPUT_EMAIL:-$ADMIN_EMAIL}"
      else
        read -r -p "Email address (Let's Encrypt SSL + default admin login) : " CANDIDATE_EMAIL
      fi
      CANDIDATE_EMAIL="$(echo "$CANDIDATE_EMAIL" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
      if is_valid_email "$CANDIDATE_EMAIL"; then
        ADMIN_EMAIL="$CANDIDATE_EMAIL"
        break
      fi
      warn "Invalid email address (e.g. you@example.com). Required to enable SSL by default and create your admin account."
    done
  else
    ADMIN_EMAIL="$(echo "${ADMIN_EMAIL:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    if ! is_valid_email "$ADMIN_EMAIL"; then
      err "Non-interactive mode (-y): please provide a valid email via STACKYDECK_ADMIN_EMAIL=you@example.com ./install.sh -y"
      exit 1
    fi
  fi

  if [ -z "$ADMIN_PASSWORD" ]; then
    ADMIN_PASSWORD="$(generate_password)"
    GENERATED_PASSWORD=true
  fi

  if [ ! -d "$STACKS_DIR_VAL" ]; then
    info "Creating stacks directory: $STACKS_DIR_VAL"
    $SUDO mkdir -p "$STACKS_DIR_VAL"
    $SUDO chown -R "${PUID_VAL}:${PGID_VAL}" "$STACKS_DIR_VAL"
  fi
  STACKS_DIR="$STACKS_DIR_VAL"

  set_env_var "TZ" "$TZ_VAL"
  set_env_var "PUID" "$PUID_VAL"
  set_env_var "PGID" "$PGID_VAL"
  set_env_var "STACKYDECK_STACKS_DIR" "$STACKS_DIR_VAL"
  set_env_var "STACKYDECK_BIND" "127.0.0.1:3001"
  set_env_var "STACKYDECK_ADMIN_DOMAIN" "$ADMIN_DOMAIN"
  set_env_var "STACKYDECK_ADMIN_EMAIL" "$ADMIN_EMAIL"
  set_env_var "STACKYDECK_ADMIN_PASSWORD" "$ADMIN_PASSWORD"
  set_env_var "STACKYDECK_COOKIE_SECURE" "false"
  chmod 600 .env
  ok ".env configured (domain: ${ADMIN_DOMAIN}, admin/SSL: ${ADMIN_EMAIL}, local bind: 127.0.0.1:3001)."
else
  ADMIN_DOMAIN="$(grep '^STACKYDECK_ADMIN_DOMAIN=' .env 2>/dev/null | cut -d= -f2- || true)"
  ADMIN_EMAIL="$(grep '^STACKYDECK_ADMIN_EMAIL=' .env 2>/dev/null | cut -d= -f2- || true)"
  ADMIN_PASSWORD="$(grep '^STACKYDECK_ADMIN_PASSWORD=' .env 2>/dev/null | cut -d= -f2- || true)"
  if [ -z "$ADMIN_PASSWORD" ] && [ -n "$ADMIN_EMAIL" ]; then
    ADMIN_PASSWORD="$(generate_password)"
    set_env_var "STACKYDECK_ADMIN_PASSWORD" "$ADMIN_PASSWORD"
    chmod 600 .env
    GENERATED_PASSWORD=true
  fi
  ok "Existing .env preserved (use './install.sh --reconfigure' to change domain or email)."
fi

# 7. Pull image (or build locally) and start containers
deploy_stack

# 8. Wait for local readiness
info "Waiting for StackyDeck to become ready..."
READY=false
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3001/api/auth/status >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done

# 8b. Verify configured admin credentials against the live API
CREDS_VERIFIED=false
if [ "$READY" = true ] && [ -n "${ADMIN_EMAIL:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ]; then
  if verify_local_login "$ADMIN_EMAIL" "$ADMIN_PASSWORD"; then
    CREDS_VERIFIED=true
    ok "Admin credentials verified for ${ADMIN_EMAIL}."
  else
    warn "The configured password in .env does not match the existing admin account in the SQLite database."
    if [ "$RECONFIGURE" = true ] && [ "$AUTO_YES" = false ]; then
      read -r -p "Reset existing admin account to ${ADMIN_EMAIL} with the password in .env? [y/N] " RESET_REPLY
      if [[ "${RESET_REPLY:-n}" =~ ^[yYoO]$ ]]; then
        $DOCKER_CMD compose exec -T stackydeck /usr/local/bin/stackydeck reset-admin "$ADMIN_EMAIL" "$ADMIN_PASSWORD"
        if verify_local_login "$ADMIN_EMAIL" "$ADMIN_PASSWORD"; then
          CREDS_VERIFIED=true
          ok "Existing admin account reset and verified!"
        fi
      fi
    else
      warn "To reset the admin account and generate a fresh working password, run: ./install.sh --reset-password"
    fi
  fi
fi

# 9. Wait for automatic Let's Encrypt HTTPS certificate
HTTPS_OK=false
if [ -n "${ADMIN_DOMAIN:-}" ] && [ -n "${ADMIN_EMAIL:-}" ]; then
  info "Waiting for automatic Let's Encrypt SSL certificate for https://${ADMIN_DOMAIN}..."
  for _ in $(seq 1 25); do
    if curl -fsS --max-time 3 "https://${ADMIN_DOMAIN}/api/auth/status" >/dev/null 2>&1; then
      HTTPS_OK=true
      break
    fi
    sleep 2
  done

  if [ "$HTTPS_OK" = true ]; then
    # StackyDeck automatically sets Secure cookies when X-Forwarded-Proto: https is present
    ok "HTTPS enabled for https://${ADMIN_DOMAIN}!"
  else
    warn "The SSL certificate could not be validated automatically yet."
    warn "Verify that the DNS A record for '${ADMIN_DOMAIN}' points to ${SERVER_IP}, then click the lock icon in 'Nginx Proxy & SSL' (or inspect: $DOCKER_CMD compose logs stackydeck)."
  fi
fi

CURRENT_USER="${SUDO_USER:-$USER}"

echo ""
if [ "$READY" = true ]; then
  ok "StackyDeck is running (only ports 22, 80, and 443 are exposed)!"
else
  warn "Containers started, but the local HTTP health check did not respond yet. Check: $DOCKER_CMD compose logs -f stackydeck"
fi

echo -e "${BOLD}"
echo "------------------------------------------"
echo "  StackyDeck Access Details"
echo "------------------------------------------"
echo -e "${NC}"
if [ "$HTTPS_OK" = true ]; then
  echo -e "Admin UI (HTTPS)      : ${GREEN}https://${ADMIN_DOMAIN}${NC}"
elif [ -n "${ADMIN_DOMAIN:-}" ]; then
  echo -e "Admin UI (HTTP)       : ${YELLOW}http://${ADMIN_DOMAIN}${NC}"
  echo "  (Verify DNS A record for '${ADMIN_DOMAIN}' -> ${SERVER_IP}, then enable SSL in 'Nginx Proxy & SSL')"
fi
if [ -n "${ADMIN_EMAIL:-}" ]; then
  echo -e "Username (email)      : ${GREEN}${ADMIN_EMAIL}${NC}"
fi
if [ -n "${ADMIN_PASSWORD:-}" ]; then
  if [ "$CREDS_VERIFIED" = true ]; then
    echo -e "Initial password      : ${GREEN}${ADMIN_PASSWORD}${NC} (verified)"
    echo "  (Auto-generated — please change it after signing in to StackyDeck!)"
  elif [ "$GENERATED_PASSWORD" = true ]; then
    echo -e "Initial password      : ${GREEN}${ADMIN_PASSWORD}${NC}"
    echo "  (If an older account already exists in DB, run: ./install.sh --reset-password)"
  else
    echo -e "Initial password      : ${YELLOW}${ADMIN_PASSWORD}${NC} (stored in .env; ignored if already changed in StackyDeck)"
  fi
fi
echo ""
echo "Fallback SSH tunnel (if needed):"
echo -e "   ${BLUE}ssh -L 3001:127.0.0.1:3001 ${CURRENT_USER}@${SERVER_IP}${NC}  -> http://localhost:3001"
echo ""
echo "Useful commands:"
echo "  - Live logs      : cd $PROJECT_DIR && docker compose logs -f"
echo "  - Reset password : cd $PROJECT_DIR && ./install.sh --reset-password"
echo "  - Reconfigure    : cd $PROJECT_DIR && ./install.sh --reconfigure"
echo "  - Setup Fail2ban : cd $PROJECT_DIR && ./install.sh --setup-fail2ban"
echo "  - Update         : cd $PROJECT_DIR && ./install.sh --update"
echo ""
