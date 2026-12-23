<p align="center">
  <img src="./docs/icon.jpg" alt="StackyDeck" width="96" />
</p>

# StackyDeck — Gestionnaire VPS 3-en-1 en Rust

[English](./README.md) | **[Français](./README.fr.md)**

Application tout-en-un légère (~30 Mo de RAM) écrite en **Rust (`axum` + `bollard` + `sysinfo` + SQLite)** avec interface **React + Vite + Tailwind** embarquée dans le binaire, déployée proprement avec Docker Compose, Nginx et Certbot.

## Fonctionnalités
- **Interface multilingue (EN / FR) & Compatible Mobile/Tablette (PWA)** — Anglais par défaut (détection automatique du français si le navigateur est en `fr`), barre de navigation basse dédiée sur smartphone, vues cartes tactiles, terminal plein écran sur mobile et support d'installation sur l'écran d'accueil (`manifest.webmanifest`).
- **Dashboard serveur & historique** — CPU, RAM, Swap, disque NVMe et réseau RX/TX en temps réel (WebSocket), graphiques historiques (15 min → 7 j) stockés dans SQLite, et consommation CPU/RAM par conteneur.
- **Stacks Docker Compose** (`/opt/stacks`) — 3 modes de création avec création automatique d'un **hôte Nginx Proxy** :
  1. **Assistant guidé (défaut)** — création visuelle multi-services avec modèles rapides (*App Web simple*, *Uptime Kuma*, *n8n*, *PostgreSQL 16*, *WordPress + MariaDB*), connexion `stackydeck-net`, ports, volumes, variables d'environnement, `depends_on` et aperçu YAML en direct.
  2. **Config YAML** — éditeur `compose.yaml` + `.env` avec bouton Coller.
  3. **Depuis `docker run`** — convertit une commande `docker run` (mono ou multi-lignes) en `compose.yaml`.
  - Actions complètes (`Up / Update / Restart / Down`) et logs en direct (WebSocket).
- **Conteneurs & Terminal interactif** — Les conteneurs utilisateur sont séparés des **conteneurs système StackyDeck protégés** (`stackydeck`, `stackydeck-nginx`, `stackydeck-certbot`, `stackydeck-updater`, logs en lecture seule). Démarrer/arrêter/redémarrer/supprimer les conteneurs utilisateur, stats CPU/RAM en direct, flux de logs et **terminal PTY `xterm.js`** directement dans le navigateur.
- **Nginx Reverse Proxy & SSL Let's Encrypt** — Validation `nginx -t` avec rollback automatique en cas d'erreur, résolution DNS dynamique Docker, support WebSockets, certificats Let's Encrypt en 1 clic et renouvellement automatique.
- **Sécurisé par défaut** — Seuls les ports **22, 80 et 443** sont exposés (le port `3001` reste sur `127.0.0.1`). L'installeur configure HTTPS sur `https://deck.<votre-domaine>` (ou `https://deck.<IP>.sslip.io` sans domaine), demande votre email (certificat SSL + identifiant admin par défaut) et génère un mot de passe aléatoire de 20 caractères modifiable après connexion.
- **Notifications & Mise à jour en 1 clic (GitHub Releases)** — Vérification en cache (toutes les 6 h) des GitHub Releases avec badge de version, bandeau d'alerte et **bouton « Mettre à jour » en 1 clic** directement dans l'interface web (télécharge d'abord la nouvelle image, redémarre proprement via un conteneur éphémère puis recharge la page), avec `./install.sh --update` en secours CLI dès qu'une nouvelle release `v*` est publiée (`git tag vX.Y.Z && git push origin vX.Y.Z`).

---

## Installation rapide (Debian 12 / Ubuntu)

### Méthode 1 — Script automatique (recommandée, image GHCR pré-compilée)
```bash
curl -fsSL https://raw.githubusercontent.com/abobier/stackydeck/main/install.sh -o install.sh
bash install.sh
```
- Télécharge **`ghcr.io/abobier/stackydeck:latest`** (compilée automatiquement via GitHub Actions — aucune compilation Rust sur votre VPS).
- Demande le **fuseau horaire**, le **domaine** (`mondomaine.be` → `deck.mondomaine.be`, ou Entrée pour `deck.<IP>.sslip.io`) et votre **adresse email** (requise pour SSL par défaut et le compte admin initial).
- Génère un mot de passe aléatoire de 20 caractères enregistré dans `.env` (`chmod 600`) et affiché en fin d'installation. Un bandeau d'alerte vous invite à le modifier après connexion.
- Mode non-interactif :
  ```bash
  STACKYDECK_ADMIN_EMAIL=vous@exemple.be ./install.sh -y
  ```
- Reconfigurer le domaine / email / SSL : `./install.sh --reconfigure`
- Réinitialiser le compte admin / générer un nouveau mot de passe : `./install.sh --reset-password`
- Mettre à jour en une commande : `./install.sh --update`
- Compiler localement depuis les sources : `./install.sh --build`

### Méthode 2 — Installation manuelle (image pré-compilée GHCR)
```bash
sudo mkdir -p /opt/stacks /opt/stackydeck
sudo chown -R "$USER:$USER" /opt/stacks /opt/stackydeck
git clone https://github.com/abobier/stackydeck.git /opt/stackydeck
cd /opt/stackydeck
cp -n .env.example .env
# Renseignez STACKYDECK_ADMIN_DOMAIN, STACKYDECK_ADMIN_EMAIL et STACKYDECK_ADMIN_PASSWORD dans .env
docker compose pull && docker compose up -d
```

---

## Exposer une application via Nginx Proxy & SSL

Dans le `compose.yaml` de votre stack, attachez votre service au réseau externe `stackydeck-net` (sans publier de port public) :

```yaml
services:
  mon-app:
    image: louislam/uptime-kuma:1
    restart: unless-stopped
    networks:
      - stackydeck-net

networks:
  stackydeck-net:
    external: true
```

Puis dans **Nginx Proxy & SSL** → **Nouvel hôte proxy**, faites pointer votre domaine vers `mon-app` et son port interne, et cliquez sur l'icône **cadenas** pour activer Let's Encrypt.

---

## Accès de secours par tunnel SSH

Le port `3001` n'écoute que sur `127.0.0.1`. Pour y accéder sans passer par Nginx :

```bash
ssh -L 3001:127.0.0.1:3001 <USER>@<IP_DU_VPS>
```

Puis ouvrez **http://localhost:3001**.
