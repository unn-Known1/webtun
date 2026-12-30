# syntax=docker/dockerfile:1.7

# Pinned to the official Docker Hub multi-arch index digest for node:22-bookworm-slim.
# Override when upgrading or testing another Node LTS release:
#   docker build --build-arg BASE_IMAGE=node:22-bookworm-slim@sha256:<verified-digest> .
ARG BASE_IMAGE=node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# ── Stage 1: Native build (node-pty) ──
FROM ${BASE_IMAGE} AS builder
WORKDIR /build

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && npm rebuild node-pty

# ── Stage 2: Minimal runtime ──
FROM ${BASE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="WebTun" \
      org.opencontainers.image.description="Self-hosted web terminal, file explorer, Git & Cloudflare Tunnel" \
      org.opencontainers.image.source="https://github.com/unn-Known1/webtun"

RUN apt-get update && apt-get install -y --no-install-recommends \
      tini tmux git openssh-client curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 1001 webtun \
    && useradd -u 1001 -g webtun -m -s /bin/bash webtun \
    && mkdir -p /app /config /workspace \
    && chown -R webtun:webtun /app /config /workspace

WORKDIR /app
COPY --from=builder --chown=webtun:webtun /build/node_modules ./node_modules
COPY --chown=webtun:webtun package.json server.js ./
COPY --chown=webtun:webtun bin ./bin
COPY --chown=webtun:webtun lib ./lib
COPY --chown=webtun:webtun public ./public

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    WEBTUN_DATA_DIR=/config \
    WORKSPACE_ROOT=/workspace \
    SHELL=/bin/bash

VOLUME ["/config", "/workspace"]
EXPOSE 3000

USER webtun

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/auth/required >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
