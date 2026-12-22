# Stage 1: Build React + Vite frontend
FROM node:22-alpine AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package.json ./
RUN npm install
COPY frontend/ ./
RUN npm run build

# Stage 2: Build Rust backend (embeds frontend/dist via rust-embed)
FROM rust:1-bookworm AS backend-builder
WORKDIR /app/backend
COPY backend/Cargo.toml ./
COPY backend/src ./src
COPY --from=frontend-builder /app/frontend/dist /app/frontend/dist
RUN cargo test --release && cargo build --release

# Stage 3: Minimal runtime image with Docker CLI + Compose plugin
FROM docker:27-cli AS docker-cli

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    tzdata \
    && rm -rf /var/lib/apt/lists/*

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=backend-builder /app/backend/target/release/vpsdeck /usr/local/bin/vpsdeck

ENV VPSDECK_LISTEN=0.0.0.0:3001
ENV VPSDECK_DATA_DIR=/data
ENV VPSDECK_STACKS_DIR=/opt/stacks
ENV VPSDECK_NGINX_CONF_DIR=/etc/nginx/conf.d
ENV VPSDECK_LETSENCRYPT_DIR=/etc/letsencrypt
ENV VPSDECK_NGINX_CONTAINER=vpsdeck-nginx
ENV VPSDECK_CERTBOT_CONTAINER=vpsdeck-certbot

EXPOSE 3001

CMD ["/usr/local/bin/vpsdeck"]
