#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# VpsDeck — Script d'installation et de mise à jour facile
# Seuls les ports 22, 80 et 443 sont nécessaires : l'interface admin est
# exposée automatiquement via Nginx sur https://deck.<votre-domaine>.
#
# Usage :
#   ./install.sh                Installation interactive (image GHCR pré-compilée)
#   ./install.sh -y             Installation automatique (valeurs par défaut)
#   ./install.sh --reconfigure  Reconfigurer le domaine/SSL (.env) et redémarrer
#   ./install.sh --update       Met à jour VpsDeck (git pull + docker compose pull)
#   ./install.sh --build        Forcer la compilation locale depuis les sources
# ==============================================================================

REPO_URL="${VPSDECK_REPO_URL:-https://github.com/abobier/vpsdeck.git}"
INSTALL_DIR="${VPSDECK_INSTALL_DIR:-/opt/vpsdeck}"
STACKS_DIR="${VPSDECK_STACKS_DIR:-/opt/stacks}"
AUTO_YES=false
UPDATE_ONLY=false
RECONFIGURE=false
LOCAL_BUILD=false

for arg in "$@"; do
  case "$arg" in
    -y|--yes) AUTO_YES=true ;;
    --update) UPDATE_ONLY=true ;;
    --reconfigure) RECONFIGURE=true ;;
    --build) LOCAL_BUILD=true ;;
    -h|--help)
      echo "Usage: $0 [-y|--yes] [--reconfigure] [--update] [--build]"
      exit 0
      ;;
    *)
      echo "Option inconnue: $arg" >&2
      exit 1
      ;;
  esac
done

# Couleurs
BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
warn()  { echo -e "${YELLOW}[ATTENTION]${NC} $*"; }
err()   { echo -e "${RED}[ERREUR]${NC} $*" >&2; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    err "Ce script doit être lancé en root ou avec sudo disponible."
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
echo "   VpsDeck — Installation / Mise à jour   "
echo "=========================================="
echo -e "${NC}"

# 1. Vérifier / installer Docker & Docker Compose v2
if ! command -v docker >/dev/null 2>&1; then
  warn "Docker n'est pas installé."
  if [ "$AUTO_YES" = true ]; then
    REPLY="o"
  else
    read -r -p "Installer Docker Engine + Compose v2 maintenant ? [O/n] " REPLY
    REPLY="${REPLY:-o}"
  fi
  if [[ "$REPLY" =~ ^[oOyY]$ ]]; then
    info "Installation de Docker depuis le dépôt officiel..."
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
    ok "Docker installé."
  else
    err "Docker est requis pour lancer VpsDeck."
    exit 1
  fi
fi

DOCKER_CMD="docker"
if ! docker info >/dev/null 2>&1; then
  if $SUDO docker info >/dev/null 2>&1; then
    DOCKER_CMD="$SUDO docker"
  else
    err "Impossible de contacter le daemon Docker. Vérifiez que le service docker est démarré."
    exit 1
  fi
fi

if ! $DOCKER_CMD compose version >/dev/null 2>&1; then
  err "Le plugin 'docker compose' (v2) est introuvable. Installez docker-compose-plugin."
  exit 1
fi
ok "Docker et Docker Compose v2 détectés."

# 2. Déterminer le dossier du projet (courant si déjà cloné, sinon /opt/vpsdeck)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/docker-compose.yml" ] && [ -f "$SCRIPT_DIR/Dockerfile" ] && [ -d "$SCRIPT_DIR/backend" ]; then
  PROJECT_DIR="$SCRIPT_DIR"
  info "Exécution depuis le dépôt existant : $PROJECT_DIR"
else
  PROJECT_DIR="$INSTALL_DIR"
  if [ ! -d "$PROJECT_DIR/.git" ]; then
    info "Préparation de $PROJECT_DIR..."
    $SUDO mkdir -p "$PROJECT_DIR"
    $SUDO chown -R "$(id -u):$(id -g)" "$PROJECT_DIR"
    info "Clonage du dépôt $REPO_URL..."
    git clone "$REPO_URL" "$PROJECT_DIR"
  fi
fi

cd "$PROJECT_DIR"

# 3. Créer le dossier des stacks Compose (/opt/stacks)
if [ ! -d "$STACKS_DIR" ]; then
  info "Création du dossier des stacks : $STACKS_DIR"
  $SUDO mkdir -p "$STACKS_DIR"
  $SUDO chown -R "$(id -u):$(id -g)" "$STACKS_DIR"
fi
ok "Dossier des stacks prêt : $STACKS_DIR"

deploy_stack() {
  if [ "$LOCAL_BUILD" = true ]; then
    info "Compilation locale de l'image VpsDeck (React + Rust)..."
    $DOCKER_CMD compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
  else
    info "Téléchargement de l'image pré-compilée (ghcr.io/abobier/vpsdeck:latest)..."
    if $DOCKER_CMD compose pull; then
      $DOCKER_CMD compose up -d
    else
      warn "Impossible de télécharger l'image GHCR (build CI peut-être en cours) — bascule en compilation locale..."
      $DOCKER_CMD compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
    fi
  fi
}

# 4. Mode mise à jour
if [ "$UPDATE_ONLY" = true ]; then
  if [ -d "$PROJECT_DIR/.git" ]; then
    info "Mise à jour du dépôt (git pull)..."
    git pull --ff-only
  fi
  deploy_stack
  $DOCKER_CMD image prune -f >/dev/null 2>&1 || true
  ok "VpsDeck a été mis à jour avec succès !"
  exit 0
fi

# 5. Vérifier si les ports 80/443 sont occupés par un autre processus (hors vpsdeck-nginx)
if command -v ss >/dev/null 2>&1; then
  for port in 80 443; do
    if ss -tlnH "sport = :$port" 2>/dev/null | grep -q . && ! $DOCKER_CMD ps --format '{{.Names}}' | grep -q '^vpsdeck-nginx$'; then
      warn "Le port $port semble déjà utilisé sur ce serveur. Arrêtez tout autre service (ex: nginx/apache natif) si le démarrage de vpsdeck-nginx échoue."
    fi
  done
fi

SERVER_IP="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
DASHED_IP="${SERVER_IP//./-}"
DEFAULT_ADMIN_DOMAIN="deck.${DASHED_IP}.sslip.io"

# 6. Configuration du fichier .env (ports 22, 80 et 443 uniquement — SSL + compte admin par défaut)
GENERATED_PASSWORD=false
ADMIN_PASSWORD=""
if [ ! -f ".env" ] || [ "$RECONFIGURE" = true ]; then
  [ ! -f ".env" ] && cp .env.example .env

  EXISTING_TZ="$(grep '^TZ=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_DOMAIN="$(grep '^VPSDECK_ADMIN_DOMAIN=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_EMAIL="$(grep '^VPSDECK_ADMIN_EMAIL=' .env 2>/dev/null | cut -d= -f2- || true)"
  EXISTING_PASSWORD="$(grep '^VPSDECK_ADMIN_PASSWORD=' .env 2>/dev/null | cut -d= -f2- || true)"

  TZ_VAL="${TZ:-${EXISTING_TZ:-Europe/Brussels}}"
  ADMIN_DOMAIN="${EXISTING_DOMAIN:-$DEFAULT_ADMIN_DOMAIN}"
  ADMIN_EMAIL="${VPSDECK_ADMIN_EMAIL:-$EXISTING_EMAIL}"
  ADMIN_PASSWORD="$EXISTING_PASSWORD"

  if [ "$AUTO_YES" = false ]; then
    read -r -p "Fuseau horaire [${TZ_VAL}] : " INPUT_TZ
    TZ_VAL="${INPUT_TZ:-$TZ_VAL}"

    echo ""
    echo "Configuration de l'accès web SSL (ports 80/443 uniquement, port 3001 fermé en externe) :"
    echo "  - Saisissez votre domaine (ex: mondomaine.be -> deviendra deck.mondomaine.be)"
    echo "  - Ou directement un sous-domaine complet (ex: deck.mondomaine.be)"
    echo "  - Ou appuyez sur Entrée pour utiliser ${ADMIN_DOMAIN}"
    read -r -p "Domaine de l'interface admin [${ADMIN_DOMAIN}] : " INPUT_DOMAIN

    if [ -n "${INPUT_DOMAIN}" ]; then
      # Nettoyer http(s):// et slash final éventuels
      CLEAN_DOMAIN="$(echo "$INPUT_DOMAIN" | sed -E 's|^https?://||; s|/.*$||' | tr '[:upper:]' '[:lower:]')"
      # Si l'utilisateur saisit un domaine racine (ex: mondomaine.be), préfixer automatiquement par deck.
      DOT_COUNT="$(echo "$CLEAN_DOMAIN" | awk -F'.' '{print NF-1}')"
      if [ "$DOT_COUNT" -eq 1 ]; then
        ADMIN_DOMAIN="deck.${CLEAN_DOMAIN}"
        info "Sous-domaine admin défini sur : ${ADMIN_DOMAIN}"
      else
        ADMIN_DOMAIN="$CLEAN_DOMAIN"
      fi
    fi

    echo ""
    while true; do
      if [ -n "$ADMIN_EMAIL" ]; then
        read -r -p "Adresse email (certificat SSL Let's Encrypt + identifiant admin) [${ADMIN_EMAIL}] : " INPUT_EMAIL
        CANDIDATE_EMAIL="${INPUT_EMAIL:-$ADMIN_EMAIL}"
      else
        read -r -p "Adresse email (certificat SSL Let's Encrypt + identifiant admin) : " CANDIDATE_EMAIL
      fi
      CANDIDATE_EMAIL="$(echo "$CANDIDATE_EMAIL" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
      if is_valid_email "$CANDIDATE_EMAIL"; then
        ADMIN_EMAIL="$CANDIDATE_EMAIL"
        break
      fi
      warn "Adresse email invalide (ex: vous@mondomaine.be). Cette adresse est requise pour activer SSL par défaut et créer votre compte admin."
    done
  else
    ADMIN_EMAIL="$(echo "${ADMIN_EMAIL:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    if ! is_valid_email "$ADMIN_EMAIL"; then
      err "Mode non-interactif (-y) : veuillez fournir une adresse email valide via VPSDECK_ADMIN_EMAIL=vous@exemple.be ./install.sh -y"
      exit 1
    fi
  fi

  if [ -z "$ADMIN_PASSWORD" ]; then
    ADMIN_PASSWORD="$(generate_password)"
    GENERATED_PASSWORD=true
  fi

  set_env_var "TZ" "$TZ_VAL"
  set_env_var "VPSDECK_BIND" "127.0.0.1:3001"
  set_env_var "VPSDECK_ADMIN_DOMAIN" "$ADMIN_DOMAIN"
  set_env_var "VPSDECK_ADMIN_EMAIL" "$ADMIN_EMAIL"
  set_env_var "VPSDECK_ADMIN_PASSWORD" "$ADMIN_PASSWORD"
  set_env_var "VPSDECK_COOKIE_SECURE" "false"
  chmod 600 .env
  ok "Fichier .env configuré (domaine: ${ADMIN_DOMAIN}, admin/SSL: ${ADMIN_EMAIL}, bind local: 127.0.0.1:3001)."
else
  # Lire les valeurs existantes de .env
  ADMIN_DOMAIN="$(grep '^VPSDECK_ADMIN_DOMAIN=' .env 2>/dev/null | cut -d= -f2- || true)"
  ADMIN_EMAIL="$(grep '^VPSDECK_ADMIN_EMAIL=' .env 2>/dev/null | cut -d= -f2- || true)"
  ADMIN_PASSWORD="$(grep '^VPSDECK_ADMIN_PASSWORD=' .env 2>/dev/null | cut -d= -f2- || true)"
  if [ -z "$ADMIN_PASSWORD" ] && [ -n "$ADMIN_EMAIL" ]; then
    ADMIN_PASSWORD="$(generate_password)"
    set_env_var "VPSDECK_ADMIN_PASSWORD" "$ADMIN_PASSWORD"
    chmod 600 .env
    GENERATED_PASSWORD=true
  fi
  ok "Fichier .env existant conservé (utilisez './install.sh --reconfigure' pour modifier le domaine ou l'email)."
fi

# 7. Téléchargement de l'image (ou build local) et démarrage des conteneurs
deploy_stack

# 8. Vérification de disponibilité locale
info "Vérification du démarrage de VpsDeck..."
READY=false
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3001/api/auth/status >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done

# 9. Vérification du certificat HTTPS Let's Encrypt si domaine + email fournis
HTTPS_OK=false
if [ -n "${ADMIN_DOMAIN:-}" ] && [ -n "${ADMIN_EMAIL:-}" ]; then
  info "Attente de la génération automatique du certificat SSL Let's Encrypt pour https://${ADMIN_DOMAIN}..."
  for _ in $(seq 1 25); do
    if curl -fsS --max-time 3 "https://${ADMIN_DOMAIN}/api/auth/status" >/dev/null 2>&1; then
      HTTPS_OK=true
      break
    fi
    sleep 2
  done

  if [ "$HTTPS_OK" = true ]; then
    set_env_var "VPSDECK_COOKIE_SECURE" "true"
    $DOCKER_CMD compose up -d vpsdeck >/dev/null 2>&1 || true
    ok "HTTPS activé et cookies sécurisés configurés pour https://${ADMIN_DOMAIN} !"
  else
    warn "Le certificat SSL n'a pas encore pu être validé automatiquement."
    warn "Vérifiez que l'enregistrement DNS A de '${ADMIN_DOMAIN}' pointe bien vers ${SERVER_IP}, puis cliquez sur le cadenas SSL dans l'onglet Nginx Proxy & SSL (ou consultez : $DOCKER_CMD compose logs vpsdeck)."
  fi
fi

CURRENT_USER="${SUDO_USER:-$USER}"

echo ""
if [ "$READY" = true ]; then
  ok "VpsDeck est démarré et opérationnel (seuls les ports 22, 80 et 443 sont exposés) !"
else
  warn "Les conteneurs sont lancés mais le test HTTP local n'a pas encore répondu. Vérifiez : $DOCKER_CMD compose logs -f vpsdeck"
fi

echo -e "${BOLD}"
echo "------------------------------------------"
echo "  Accès à VpsDeck"
echo "------------------------------------------"
echo -e "${NC}"
if [ "$HTTPS_OK" = true ]; then
  echo -e "Interface admin HTTPS : ${GREEN}https://${ADMIN_DOMAIN}${NC}"
elif [ -n "${ADMIN_DOMAIN:-}" ]; then
  echo -e "Interface admin HTTP  : ${YELLOW}http://${ADMIN_DOMAIN}${NC}"
  echo "  (Vérifiez le DNS A de '${ADMIN_DOMAIN}' vers ${SERVER_IP}, puis activez HTTPS en 1 clic dans 'Nginx Proxy & SSL')"
fi
if [ -n "${ADMIN_EMAIL:-}" ]; then
  echo -e "Identifiant (email)   : ${GREEN}${ADMIN_EMAIL}${NC}"
fi
if [ -n "${ADMIN_PASSWORD:-}" ]; then
  if [ "$GENERATED_PASSWORD" = true ]; then
    echo -e "Mot de passe initial  : ${GREEN}${ADMIN_PASSWORD}${NC}"
    echo "  (Généré automatiquement — modifiez-le dès votre première connexion dans VpsDeck !)"
  else
    echo -e "Mot de passe initial  : ${YELLOW}${ADMIN_PASSWORD}${NC} (conservé dans .env ; ignoré si vous l'avez déjà modifié dans VpsDeck)"
  fi
fi
echo ""
echo "Accès de secours par tunnel SSH (si besoin) :"
echo -e "   ${BLUE}ssh -L 3001:127.0.0.1:3001 ${CURRENT_USER}@${SERVER_IP}${NC}  -> http://localhost:3001"
echo ""
echo "Commandes utiles :"
echo "  - Logs en direct : cd $PROJECT_DIR && docker compose logs -f"
echo "  - Reconfigurer   : cd $PROJECT_DIR && ./install.sh --reconfigure"
echo "  - Mettre à jour  : cd $PROJECT_DIR && ./install.sh --update"
echo ""
