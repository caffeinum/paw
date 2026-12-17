FROM node:24.21.0-bookworm-slim

# 0.192 boots a hostname --server that resolves only to local addresses (start.sh pins $PUBLIC_HOST to
# 127.0.0.1). Rehearsed 2026-12-03 locally with the e55abc48b8ac fleet (cotal 0.110): issued-store
# recreate, DMs, restarts, a broker bounce and --rotate-sys all clean.
ARG COTAL_VERSION=0.192.0
ARG LEGO_VERSION=5.5.2
ARG LEGO_SHA256=2a35505089e7772c92e1e9ac144df91151ef2eca8568630db0ff91fca06d9bef
ARG TAILSCALE_VERSION=1.106.4
ARG TAILSCALE_SHA256=b2ed0c7b6109669d690ceef57e9112a0fc24f45c5cafacdc2ae999a91d1050f1

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl procps \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /tmp/lego.tgz "https://github.com/go-acme/lego/releases/download/v${LEGO_VERSION}/lego_v${LEGO_VERSION}_linux_amd64.tar.gz" \
 && echo "${LEGO_SHA256}  /tmp/lego.tgz" | sha256sum -c - \
 && tar -xzf /tmp/lego.tgz -C /usr/local/bin lego && rm /tmp/lego.tgz

# Tailscale (README "Tailscale"): tailscaled in userspace networking, started by tailscale.sh.
RUN curl -fsSL -o /tmp/tailscale.tgz "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz" \
 && echo "${TAILSCALE_SHA256}  /tmp/tailscale.tgz" | sha256sum -c - \
 && tar -xzf /tmp/tailscale.tgz -C /usr/local/bin --strip-components=1 \
      "tailscale_${TAILSCALE_VERSION}_amd64/tailscale" "tailscale_${TAILSCALE_VERSION}_amd64/tailscaled" \
 && rm /tmp/tailscale.tgz && tailscale version

# cotal-ai pins every @cotal-ai/* dependency to its own exact version; nats-server comes with it.
RUN npm install -g --ignore-scripts "cotal-ai@${COTAL_VERSION}" && cotal --version

# NATS monitoring (varz/connz/jsz/healthz) on :$NATS_MONITOR_PORT (fly.toml does not publish it). `cotal up` renders its own
# server.conf with no monitoring option, but runs a nats-server on PATH ahead of its bundled one when that
# reports the stack's version floor and is root-owned and not writable by others. This wrapper execs the
# bundled binary and adds --http_port only to a broker start (`-c <conf>`), never to `--version`. For cotal's
# broker config it also starts from a copy with the tls block's `timeout: $NATS_TLS_TIMEOUT` (README "Known").
COPY nats-server-wrapper.sh /tmp/nats-server-wrapper.sh
RUN bundled=$(cd /usr/local/lib/node_modules/cotal-ai/node_modules/@cotal-ai/cli \
      && node --input-type=module -e 'const m = await import("@eplightning/nats-server-linux-x64"); console.log(m.getBinaryPath())') \
 && test -x "$bundled" \
 && sed "s|@BUNDLED_NATS_SERVER@|$bundled|" /tmp/nats-server-wrapper.sh > /usr/local/bin/nats-server \
 && rm /tmp/nats-server-wrapper.sh && chown root:root /usr/local/bin/nats-server && chmod 0755 /usr/local/bin/nats-server \
 && nats-server --version

# Optional: paw at a pinned caffeinum/paw commit, for the agent-office bridge (README "Office bridge").
# Empty (the default) installs nothing. caffeinum/paw is public, so no build secret is needed.
ARG PAW_REF=""
RUN if [ -n "$PAW_REF" ]; then \
      apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/* \
      && git init -q /opt/paw && cd /opt/paw \
      && git fetch -q --depth 1 https://github.com/caffeinum/paw.git "$PAW_REF" && git checkout -q FETCH_HEAD \
      && npm install -g --ignore-scripts pnpm@11.1.2 \
      && pnpm install --frozen-lockfile --prod --ignore-scripts \
      && rm -rf .git /root/.cache /root/.local/share/pnpm/store \
      && node bin/paw.mjs office --help >/dev/null; \
    fi

COPY start.sh /usr/local/bin/start.sh
COPY office-bridge.sh /usr/local/bin/office-bridge.sh
COPY tailscale.sh /usr/local/bin/tailscale.sh
ENV HOME=/data/home COTAL_NO_PROMPT=1 COTAL_SKIP_CONNECTOR_SEED=1 NATS_MONITOR_PORT=8222
CMD ["/usr/local/bin/start.sh"]
