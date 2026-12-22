# Stage 1: Build React + Vite frontend
FROM node:22-alpine AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package.json ./
RUN npm install
COPY frontend/ ./
RUN npm run build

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
RUN apk add --no-cache ca-certificates tzdata

COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose
RUN /usr/local/bin/docker-compose version

COPY --from=backend-builder /app/backend/target/release/vpsdeck /usr/local/bin/vpsdeck

ARG VPSDECK_VERSION=""
ENV VPSDECK_VERSION=${VPSDECK_VERSION}
ENV VPSDECK_LISTEN=0.0.0.0:3001
ENV VPSDECK_DATA_DIR=/data
ENV VPSDECK_STACKS_DIR=/opt/stacks
ENV VPSDECK_NGINX_CONF_DIR=/etc/nginx/conf.d
ENV VPSDECK_LETSENCRYPT_DIR=/etc/letsencrypt
ENV VPSDECK_NGINX_CONTAINER=vpsdeck-nginx
ENV VPSDECK_CERTBOT_CONTAINER=vpsdeck-certbot

EXPOSE 3001

CMD ["/usr/local/bin/vpsdeck"]
