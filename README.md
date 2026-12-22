# VpsDeck — 3-en-1 en Rust (Docker Compose + Nginx Proxy/SSL + Dashboard Serveur)

Application tout-en-un légère (~30 Mo de RAM) écrite en **Rust (`axum` + `bollard` + `sysinfo` + SQLite)** avec interface **React/Vite** embarquée dans le binaire.

## Fonctionnalités
- **Dashboard serveur & historique** : CPU, RAM, Swap, Disque NVMe, Réseau RX/TX en temps réel (WebSocket) + graphiques historiques (15 min → 7 jours) + consommation CPU/RAM par conteneur.
- **Stacks Docker Compose** (`/opt/stacks`) : éditeur `compose.yaml` + `.env`, déploiement (`Up / Update / Restart / Down`), logs en direct (WebSocket) et **convertisseur `docker run` → `compose.yaml`**.
- **Conteneurs & Terminal interactif** : gestion complète des conteneurs, logs en direct et **terminal PTY `xterm.js`** directement dans le navigateur.
- **Nginx Reverse Proxy & SSL Let's Encrypt** : création d'hôtes proxy avec validation `nginx -t` + rollback automatique en cas d'erreur, support WebSockets, certificats Let's Encrypt en 1 clic et renouvellement automatique.

---

## Installation rapide sur un VPS Debian 12 / Ubuntu

### Méthode 1 — Script automatique (recommandée, sans compilation sur le VPS)
```bash
curl -fsSL https://raw.githubusercontent.com/abobier/vpsdeck/main/install.sh -o install.sh
bash install.sh
```
- Utilise directement l'image Docker pré-compilée **`ghcr.io/abobier/vpsdeck:latest`** (générée automatiquement via GitHub Actions).
- **Seuls les ports `22`, `80` et `443` restent exposés** (le port `3001` reste sur `127.0.0.1`).
- Le script demande votre **adresse email** (requise par défaut) : elle sert à la fois pour le certificat **SSL Let's Encrypt** sur **`https://deck.<votre-domaine>`** *(ou `https://deck.<IP>.sslip.io`)* **et** comme **identifiant administrateur par défaut**.
- Un **mot de passe initial aléatoire** est généré automatiquement et affiché en fin d'installation (modifiable ensuite depuis l'interface VpsDeck après connexion).
- Mode non-interactif : `VPSDECK_ADMIN_EMAIL=vous@exemple.be ./install.sh -y`
- Reconfigurer le domaine/SSL plus tard : `./install.sh --reconfigure`
- Mettre à jour VpsDeck en une commande : `./install.sh --update`
- Compiler localement depuis les sources : `./install.sh --build`

### Méthode 2 — Manuelle (image pré-compilée GHCR)
```bash
sudo mkdir -p /opt/stacks /opt/vpsdeck
sudo chown -R "$USER:$USER" /opt/stacks /opt/vpsdeck
git clone https://github.com/abobier/vpsdeck.git /opt/vpsdeck
cd /opt/vpsdeck
cp -n .env.example .env
docker compose pull && docker compose up -d
```

### Accéder à VpsDeck en toute sécurité
Par défaut, VpsDeck n'est **pas** exposé sur Internet (`127.0.0.1:3001`).

- **Accès immédiat par tunnel SSH** (depuis ton PC local) :
  ```bash
  ssh -L 3001:127.0.0.1:3001 <USER>@<IP_DU_VPS>
  ```
  Puis ouvre **http://localhost:3001** dans ton navigateur et crée ton compte administrateur.

- **Option HTTPS avec ton domaine** (ex. `panel.mondomaine.be`) :
  1. Crée un enregistrement DNS `A` pointant vers `<IP_DU_VPS>`.
  2. Dans l'onglet **Nginx Proxy & SSL** de VpsDeck, ajoute un hôte :
     - Domaine : `panel.mondomaine.be`
     - Destination : `http` → `vpsdeck` : `3001` (avec WebSockets activé)
  3. Clique sur l'icône **Cadenas (SSL)** pour générer le certificat Let's Encrypt.
  4. Passe `VPSDECK_COOKIE_SECURE=true` dans `/opt/vpsdeck/.env` puis `docker compose up -d`.

### 5. Exposer une application déployée via Stacks Compose
Dans le `compose.yaml` de ta stack, attache ton service au réseau externe `vpsdeck-net` (sans publier de port public) :
```yaml
services:
  mon-app:
    image: louislam/uptime-kuma:1
    restart: unless-stopped
    networks:
      - vpsdeck-net

networks:
  vpsdeck-net:
    external: true
```
Puis crée simplement un hôte dans **Nginx Proxy & SSL** pointant vers `mon-app` et son port interne !
