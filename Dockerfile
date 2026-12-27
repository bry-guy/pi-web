FROM node:22-bookworm-slim

ARG TARGETARCH

ENV NODE_ENV=production \
    PORT=3141 \
    PI_WEB_MODE=real \
    PI_KEEPALIVE=off \
    HOME=/data/home \
    XDG_CONFIG_HOME=/data/home/.config \
    XDG_DATA_HOME=/data/home/.local/share \
    XDG_CACHE_HOME=/data/home/.cache

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
      openssh-client \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) \
        openshell_arch="x86_64-unknown-linux-musl"; \
        openshell_sha="2467a09d839bb9af43bf1d649d72e77e596578cbd8e567b6e55a0c504c222f5f"; \
        gh_sha="79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f"; \
        kubectl_sha="293977e3cb48e669a1354d643a61ff736337e6869a6ce5e109428fadda8e1fcf8597ebdbedfafd60fd096e1521fab4dfade6430c1911d1f4f05f7737dc5c453a"; \
        ;; \
      arm64) \
        openshell_arch="aarch64-unknown-linux-musl"; \
        openshell_sha="a6ad4833ca22a077d844e8405eae4092b32c9ae1e53b1b2151d77374117ff4c0"; \
        gh_sha="b1278c75107423d818f1937fd92cafc9e5e9b606631568f68d7fb816f5885a02"; \
        kubectl_sha="a6e50ef7c702bb4ea9ae23049f9b9f21836f1a80576b7a29915d780b23f61bc712748767c951a437552a182349f55132c67a620fedde6401c2e4af58de078078"; \
        ;; \
      *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac; \
    tmp="$(mktemp -d)"; \
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 120 -o "$tmp/openshell.tar.gz" \
      "https://github.com/ai-openshell/openshell/releases/download/v0.1.10/openshell-${openshell_arch}.tar.gz"; \
    echo "${openshell_sha}  $tmp/openshell.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/openshell.tar.gz" -C "$tmp" openshell; \
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 120 -o "$tmp/gh.tar.gz" \
      "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_${arch}.tar.gz"; \
    echo "${gh_sha}  $tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/gh.tar.gz" -C "$tmp" "gh_2.105.0_linux_${arch}/bin/gh"; \
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 120 -o "$tmp/kubernetes-client.tar.gz" \
      "https://dl.k8s.io/v1.34.5/kubernetes-client-linux-${arch}.tar.gz"; \
    echo "${kubectl_sha}  $tmp/kubernetes-client.tar.gz" | sha512sum -c -; \
    tar -xzf "$tmp/kubernetes-client.tar.gz" -C "$tmp" kubernetes/client/bin/kubectl; \
    install -m 0755 "$tmp/openshell" /usr/local/bin/openshell; \
    install -m 0755 "$tmp/kubernetes/client/bin/kubectl" /usr/local/bin/kubectl; \
    install -m 0755 "$tmp/gh_2.105.0_linux_${arch}/bin/gh" /usr/local/bin/gh; \
    rm -rf "$tmp"

# Reads subscription quotas (Settings → Usage). The static build, since the other one needs a newer glibc.
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) codexbar_arch="x86_64"; codexbar_sha="17e9edc52fe3d54fd256b6af1d70ec8b85bd375e6101d5b150179d1dc9b8f371" ;; \
      arm64) codexbar_arch="aarch64"; codexbar_sha="c61d83c82b27e1437b46efd8d7458d5e722cad618af5bbe190e9817a44539839" ;; \
    esac; \
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 300 -o /tmp/codexbar.tar.gz \
      "https://github.com/steipete/CodexBar/releases/download/v0.88.3/CodexBarCLI-v0.88.3-linux-musl-${codexbar_arch}.tar.gz"; \
    echo "${codexbar_sha}  /tmp/codexbar.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/codexbar; \
    tar -xzf /tmp/codexbar.tar.gz -C /opt/codexbar; \
    ln -s /opt/codexbar/CodexBarCLI /usr/local/bin/codexbar; \
    rm /tmp/codexbar.tar.gz

COPY package.json package-lock.json ./

RUN npm ci --omit=dev --ignore-scripts \
    && npm cache clean --force

COPY PI_SYNC_COMMIT ./
COPY scripts/install-pi-sync.sh ./scripts/
RUN ./scripts/install-pi-sync.sh \
    && rm -rf .cache \
    && npm cache clean --force

COPY PI_CANONICAL_MEMORY_COMMIT ./
COPY scripts/install-pi-canonical-memory.sh ./scripts/
RUN ./scripts/install-pi-canonical-memory.sh \
    && rm -rf .cache

COPY server ./server
COPY workspaced ./workspaced

COPY public ./public

RUN mkdir -p /data/home \
    && printf '#!/bin/sh\nexec node /app/server/git-credential-helper.js "$@"\n' > /usr/local/bin/pi-web-git-credential-helper \
    && chmod 0755 /usr/local/bin/pi-web-git-credential-helper \
    && git config --system credential.https://github.com.helper /usr/local/bin/pi-web-git-credential-helper \
    && chown -R node:node /data

ARG PI_WEB_BUILD_ID=development
ENV PI_WEB_BUILD_ID=$PI_WEB_BUILD_ID

USER node
EXPOSE 3141
CMD ["node", "server/index.js"]
