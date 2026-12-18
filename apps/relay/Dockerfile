# syntax=docker/dockerfile:1.10

ARG VITE_PLUS_VERSION=1.11.1

FROM ghcr.io/voidzero-dev/vite-plus:${VITE_PLUS_VERSION} AS runtime-deps

WORKDIR /runtime

COPY --chown=vp:vp .node-version ./
COPY --chown=vp:vp apps/relay/package.runtime.json ./package.json
COPY --chown=vp:vp apps/relay/pnpm-lock.runtime.yaml ./pnpm-lock.yaml
COPY --chown=vp:vp apps/relay/runtime.npmrc ./.npmrc
RUN --mount=type=cache,target=/home/vp/.local/share/pnpm/store,uid=1000,gid=1000,sharing=locked \
  vp install --prod --frozen-lockfile --ignore-scripts

FROM ghcr.io/voidzero-dev/vite-plus:${VITE_PLUS_VERSION} AS build

WORKDIR /source

COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
COPY --chown=vp:vp apps/relay/package.json ./apps/relay/package.json
COPY --chown=vp:vp packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=vp:vp packages/operations/package.json ./packages/operations/package.json
COPY --chown=vp:vp packages/telemetry/package.json ./packages/telemetry/package.json
COPY --chown=vp:vp patches ./patches
RUN --mount=type=cache,target=/home/vp/.local/share/pnpm/store,uid=1000,gid=1000,sharing=locked \
  vp install --frozen-lockfile --ignore-scripts --filter relay...

COPY --chown=vp:vp tsconfig.json vite.config.ts release.json ./
COPY --chown=vp:vp apps/relay ./apps/relay
COPY --chown=vp:vp packages/contracts ./packages/contracts
COPY --chown=vp:vp packages/operations ./packages/operations
COPY --chown=vp:vp packages/telemetry ./packages/telemetry

ARG SOURCE_COMMIT
ARG KILN_VERSION
# Telemetry defaults are baked into the bundle, not the image environment:
# the Relay updater carries a container's environment into its replacement,
# so image ENV values would outlive the release that set them.
ARG OTEL_EXPORTER_OTLP_ENDPOINT
ARG OTEL_EXPORTER_OTLP_HEADERS
ARG OTEL_LOGS_EXPORTER
ARG OTEL_METRICS_EXPORTER
ARG OTEL_RESOURCE_ATTRIBUTES
ARG OTEL_TRACES_EXPORTER
ARG OTEL_TRACES_SAMPLER_ARG
ENV SOURCE_COMMIT=$SOURCE_COMMIT
ENV KILN_VERSION=$KILN_VERSION
RUN vp run relay#build

# Docker runs the HEALTHCHECK every interval, so it is a static native binary
# instead of a Node.js process. Test natively, then cross-compile on the build
# platform; the stage only depends on the checker source, so it stays cached.
FROM --platform=$BUILDPLATFORM golang:1.27.2-alpine AS healthcheck

ARG TARGETOS
ARG TARGETARCH
ENV CGO_ENABLED=0
WORKDIR /src
COPY apps/relay/healthcheck ./
RUN --mount=type=cache,target=/root/.cache/go-build \
  go test ./... \
  && GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/kiln-relay-healthcheck .

# Holds a public database's port, refusing clients that don't ask for TLS.
# The Relay starts it from its own image, one per public database.
FROM --platform=$BUILDPLATFORM golang:1.27.2-alpine AS database-gate

ARG TARGETOS
ARG TARGETARCH
ENV CGO_ENABLED=0
WORKDIR /src
COPY apps/relay/database-gate ./
RUN --mount=type=cache,target=/root/.cache/go-build \
  go test ./... \
  && GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/kiln-database-gate .

COPY apps/relay/storage-gate /src/storage-gate
RUN --mount=type=cache,target=/root/.cache/go-build \
  cd /src/storage-gate && go test ./... \
  && GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/kiln-storage-gate .

# The standalone Compose and buildx binaries the Relay runs for app
# deployments (Compose v5.5.1 and buildx v0.37.2, as docker:29.8.2-cli
# bundled them), pinned by checksum for each architecture.
FROM scratch AS compose-amd64
ADD --checksum=sha256:db1889184726840f75c4f9c001048430d4f25b3be3cb084d3ddd762bc0aed576 --chmod=755 \
  https://github.com/docker/compose/releases/download/v5.5.1/docker-compose-linux-x86_64 /docker-compose
ADD --checksum=sha256:982ca20490b45ed1ec8d99795974d3d874a358f75938c9c237305010e6b7e548 --chmod=755 \
  https://github.com/docker/buildx/releases/download/v0.37.2/buildx-v0.37.2.linux-amd64 /docker-buildx

FROM scratch AS compose-arm64
ADD --checksum=sha256:732e3a84c1a0f67256ce80bc2598a24546b10ca05f9faa97efceb1171ece2ef7 --chmod=755 \
  https://github.com/docker/compose/releases/download/v5.5.1/docker-compose-linux-aarch64 /docker-compose
ADD --checksum=sha256:efa38cb7aa7db2dbb9ad049b00b0a9737f66f033626177b5a4e845184ad7ab29 --chmod=755 \
  https://github.com/docker/buildx/releases/download/v0.37.2/buildx-v0.37.2.linux-arm64 /docker-buildx

FROM compose-${TARGETARCH} AS compose

FROM restic/restic:0.20.0 AS restic

# Syft inventories the host and the images it runs, for Hearth's
# vulnerability checks, in helpers the Relay starts from its own image.
FROM ghcr.io/anchore/syft:v1.55.0@sha256:4cc92b64ca74ffca4c94d4c8fcc01f217731375300be14d0b6eeb2e82eaa110a AS syft

# The tools both runtimes ship, at their paths in the image. Compose runs on
# its own from PATH; buildx is a plugin, where Compose and the Relay find it.
FROM scratch AS tools
COPY --from=compose /docker-compose /usr/local/bin/docker-compose
COPY --from=compose /docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=restic /usr/bin/restic /usr/bin/restic
COPY --from=syft /syft /usr/local/bin/syft
COPY --from=healthcheck /out/kiln-relay-healthcheck /usr/local/bin/kiln-relay-healthcheck
COPY --from=database-gate /out/kiln-storage-gate /usr/local/bin/kiln-storage-gate
COPY --from=database-gate /out/kiln-database-gate /usr/local/bin/kiln-database-gate

# The Relay on Node, which Relays ran before the AOT image. Build it with
# --target runtime.
FROM gcr.io/distroless/nodejs24-debian12 AS runtime

ARG KILN_GIT_REPO=https://github.com/kiln-site/kiln
ENV KILN_GIT_REPO=$KILN_GIT_REPO
ENV KILN_DEFAULT_GIT_REPO=$KILN_GIT_REPO
ENV NODE_ENV=production
# node:sqlite is still experimental in Node 24, and its warning showed in every
# Relay process and `kiln-relay` command. Docker adds image variables a
# replaced container lacks, so updated Relays get this too.
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app

COPY --from=tools / /
COPY --from=runtime-deps /runtime/node_modules ./node_modules
COPY apps/relay/package.runtime.json ./package.json
RUN ["/nodejs/bin/node", "--input-type=module", "-e", "await import('reflect-metadata'); const manifest = await import('./package.json', { with: { type: 'json' } }); await Promise.all(Object.keys(manifest.default.dependencies).map((name) => import(name)))"]
COPY --from=build /source/apps/relay/dist ./dist
COPY --chmod=755 apps/relay/bin/kiln-relay.mjs /usr/local/bin/kiln-relay

ARG KILN_VERSION
ARG SOURCE_COMMIT

# Keep the legacy source label until older Relays have received the
# repository-rename compatibility check. io.kiln.relay.features names what
# the installer can ask of this Relay: ip-certificates, a Let's Encrypt
# certificate for an IP address behind its Traefik; control-dial, a Relay
# that connects to Kiln itself; replace, `kiln-relay replace`, which
# replaces a Relay already installed with this image.
ARG KILN_IMAGE_SOURCE=https://github.com/kiln-site/hearth
LABEL org.opencontainers.image.source="${KILN_IMAGE_SOURCE}" \
  org.opencontainers.image.version="${KILN_VERSION}" \
  org.opencontainers.image.revision="${SOURCE_COMMIT}" \
  io.kiln.component="relay" \
  io.kiln.relay.features="ip-certificates,control-dial,replace"

EXPOSE 4100 2022
# The checker probes the loopback-only plain-HTTP listener on
# KILN_RELAY_HEALTH_PORT (default 4101), which is never published. The 1s start
# interval lets the self-updater see a replacement become healthy quickly.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --start-interval=1s --retries=3 \
  CMD ["/usr/local/bin/kiln-relay-healthcheck"]
# Node's entrypoint runs the Relay as `kiln-relay` with no role. Older
# Relays update by starting dist/src/updater.mjs with the same entrypoint.
CMD ["/usr/local/bin/kiln-relay"]

# Bun compiles the Relay's bundle ahead of time into one native executable
# with every role in it, for the platform it builds on. It's a canary, the
# first with `bun compile --aot`, pinned by digest.
FROM oven/bun:canary@sha256:eadf4c0b0526fff32af65905b56d825c7198a0ed3685f47ebff6faad43bcf792 AS aot-build

WORKDIR /app
COPY --from=runtime-deps /runtime/node_modules ./node_modules
COPY apps/relay/package.runtime.json ./package.json
COPY --from=build /source/apps/relay/dist ./dist
# sharp loads libvips from beside its own package, which can't be embedded,
# so it stays on disk: its packages, out of pnpm's links. Nothing compiles
# code from strings once zod is jitless, so the executable refuses to.
RUN bun compile --aot --aot-allow-code-from-disk \
    --disallow-code-generation-from-strings --external sharp \
    --outfile /out/kiln-relay dist/src/kiln-relay.mjs \
  && mkdir /out/node_modules \
  && cp -RL node_modules/.pnpm/sharp@*/node_modules/. /out/node_modules/

# The Relay as one executable Bun compiled ahead of time, on glibc without
# Node: the published image, as the last stage.
FROM gcr.io/distroless/cc-debian12 AS runtime-aot

ARG KILN_GIT_REPO=https://github.com/kiln-site/kiln
ENV KILN_GIT_REPO=$KILN_GIT_REPO
ENV KILN_DEFAULT_GIT_REPO=$KILN_GIT_REPO
ENV NODE_ENV=production
WORKDIR /app

COPY --from=tools / /
COPY --from=aot-build /out/node_modules ./node_modules
COPY --from=aot-build /out/kiln-relay /usr/local/bin/kiln-relay

ARG KILN_VERSION
ARG SOURCE_COMMIT

# Keep the legacy source label until older Relays have received the
# repository-rename compatibility check. io.kiln.relay.features names what
# the installer can ask of this Relay: ip-certificates, a Let's Encrypt
# certificate for an IP address behind its Traefik; control-dial, a Relay
# that connects to Kiln itself; replace, `kiln-relay replace`, which
# replaces a Relay already installed with this image.
ARG KILN_IMAGE_SOURCE=https://github.com/kiln-site/hearth
LABEL org.opencontainers.image.source="${KILN_IMAGE_SOURCE}" \
  org.opencontainers.image.version="${KILN_VERSION}" \
  org.opencontainers.image.revision="${SOURCE_COMMIT}" \
  io.kiln.component="relay" \
  io.kiln.relay.features="ip-certificates,control-dial,replace"

EXPOSE 4100 2022
# The checker probes the loopback-only plain-HTTP listener on
# KILN_RELAY_HEALTH_PORT (default 4101), which is never published. The 1s start
# interval lets the self-updater see a replacement become healthy quickly.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --start-interval=1s --retries=3 \
  CMD ["/usr/local/bin/kiln-relay-healthcheck"]
ENTRYPOINT ["/usr/local/bin/kiln-relay"]
