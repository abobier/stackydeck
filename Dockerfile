# Stage 1: Build React + Vite frontend
FROM node:22-alpine AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package.json ./
RUN npm install
COPY frontend/ ./
RUN npm test && npm run build

# Stage 2: Build static Rust backend against musl (embeds frontend/dist via rust-embed)
FROM rust:1-alpine AS backend-builder
RUN apk add --no-cache musl-dev gcc
WORKDIR /app/backend
COPY backend/Cargo.toml ./
COPY backend/src ./src
COPY --from=frontend-builder /app/frontend/dist /app/frontend/dist
RUN cargo test --release && cargo build --release

# Stage 3: Minimal Alpine runtime with standalone docker-compose only (no ~45MB docker CLI)
FROM docker:27-cli AS docker-cli

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata openssl util-linux

COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose
RUN /usr/local/bin/docker-compose version

COPY --from=backend-builder /app/backend/target/release/stackydeck /usr/local/bin/stackydeck

ARG STACKYDECK_VERSION=""
ENV STACKYDECK_VERSION=${STACKYDECK_VERSION}
ENV STACKYDECK_LISTEN=0.0.0.0:3001
ENV STACKYDECK_DATA_DIR=/data
ENV STACKYDECK_STACKS_DIR=/opt/stacks
ENV STACKYDECK_NGINX_CONF_DIR=/etc/nginx/conf.d
ENV STACKYDECK_LETSENCRYPT_DIR=/etc/letsencrypt
ENV STACKYDECK_NGINX_CONTAINER=stackydeck-nginx
ENV STACKYDECK_CERTBOT_CONTAINER=stackydeck-certbot

EXPOSE 3001

CMD ["/usr/local/bin/stackydeck"]
