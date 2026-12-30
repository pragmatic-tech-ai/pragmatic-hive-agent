# syntax=docker/dockerfile:1
# pragmatic-hive-agent: one image, built from this repository alone; every @pragmatic-tech-ai package comes from GitHub Packages
# through the lock (no sibling checkout). Rendered by pragmatic-container-template (@pragmatic-tech-ai/pragmatic-release-toolkit).
# The image carries its component descriptor at /pragmatic/component.json and the descriptor's digest as the label
# ai.pragmatic-tech.component.digest. Build in two steps (docker-bake.hcl): `components` exports the descriptor, its
# digest and the bake override that hands the image target its COMPONENT_APP and COMPONENT_DIGEST, then the image:
#   NPMRC_FILE=$HOME/.npmrc docker buildx bake -f docker-bake.hcl --allow=fs.read=$HOME/.npmrc components
#   NPMRC_FILE=$HOME/.npmrc VERSION=0.1.0 GIT_SHA=$(git rev-parse HEAD) docker buildx bake -f docker-bake.hcl \
#     -f .components/docker-bake.components.json --allow=fs.read=$HOME/.npmrc pragmatic-hive-agent
# NPMRC_FILE names an .npmrc able to read @pragmatic-tech-ai packages; it reaches the build only as the BuildKit secret
# `npmrc`, never as an ARG, an ENV or a layer (.dockerignore keeps the repository's own .npmrc out of the context).
# The image paths sit under /workspace/pragmatic-hive-agent, the layout pragmatic-closure-check reads this file with.

FROM node:22@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb AS deps
WORKDIR /workspace/pragmatic-hive-agent
# Native addons (lmdb, where an app reaches it) need a C toolchain.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
# The manifests and the lock first, so the install layer is reused while they do not change.
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=true \
    npm ci --no-audit --no-fund

FROM deps AS compile
COPY . .
RUN npm run build
# closure.json, this Dockerfile and the code must agree (package.json `pragmaticClosureCheck`), checked on the very tree
# the image is cut from.
RUN ./node_modules/.bin/pragmatic-closure-check

# The component descriptor, from the repository's descriptor class: dist/release-components.js exports `Components`, an
# IReleaseComponentSource of this one app (ContainerComponentSource). `component-set` writes it with its digest and the
# bake override; the `components` bake target exports them before the image is baked, since a label value must be known
# when the build starts.
FROM compile AS component-set
RUN ./node_modules/.bin/pragmatic-component-descriptors --components dist/release-components.js emit-all --out /components

FROM scratch AS components
COPY --from=component-set /components /

# The descriptor the image carries: the CLI refuses one whose digest is not COMPONENT_DIGEST (the label value), and the
# bytes written are hashed once more, so /pragmatic/component.json and the label always agree. A build without the
# override stops here.
FROM compile AS component
ARG COMPONENT_APP
ARG COMPONENT_DIGEST
RUN [ "$COMPONENT_APP" = "pragmatic-hive-agent" ] \
    || { echo "COMPONENT_APP is not pragmatic-hive-agent: bake with the .components/docker-bake.components.json override" >&2; exit 1; }
RUN ./node_modules/.bin/pragmatic-component-descriptors --components dist/release-components.js emit --app "pragmatic-hive-agent" --digest "$COMPONENT_DIGEST" --out /component/component.json
RUN [ "sha256:$(sha256sum /component/component.json | cut -d ' ' -f 1)" = "$COMPONENT_DIGEST" ] \
    || { echo "component descriptor digest mismatch: bake with the .components/docker-bake.components.json override" >&2; exit 1; }

# Production dependencies only; source maps and build info dropped.
FROM compile AS build
RUN npm prune --omit=dev --no-audit --no-fund \
    && find . -type f \( -name '*.map' -o -name '*.tsbuildinfo' \) -delete

# Helm 3 alone, for an app that installs charts but drives no clusters (the hive agent, C3.4): no kubectl/kind/docker CLI.
# The download is checked against a pinned sha256 for the build's TARGETARCH. Upstream checksums:
# get.helm.sh/helm-<v>-linux-<arch>.tar.gz.sha256sum. The stage is named provisioning-tools so the shared helm COPY applies.
FROM node:22-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS provisioning-tools
ARG TARGETARCH
ARG HELM_VERSION=v3.22.1
ARG HELM_SHA256_AMD64=896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea
ARG HELM_SHA256_ARM64=4c29e286b279d170fa048ddfc3e4e83dcd069ca9c52102766ba672d7149e694d
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in amd64|arm64) ;; *) echo "unsupported TARGETARCH $TARGETARCH" >&2; exit 1 ;; esac; \
    mkdir -p /tools && cd /tools; \
    case "$TARGETARCH" in amd64) H="$HELM_SHA256_AMD64" ;; arm64) H="$HELM_SHA256_ARM64" ;; esac; \
    curl -fsSL -o helm.tgz "https://get.helm.sh/helm-${HELM_VERSION}-linux-${TARGETARCH}.tar.gz"; \
    echo "$H  helm.tgz" | sha256sum -c -; \
    tar -xzf helm.tgz "linux-${TARGETARCH}/helm" && mv "linux-${TARGETARCH}/helm" ./helm && rm -rf "linux-${TARGETARCH}" helm.tgz; \
    chmod 0755 helm

FROM node:22-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS runtime
ENV NODE_ENV=production
# The service runs as 10001 (uid and gid); the app tree is root's and read-only to it, but for the directories the render
# option WritableDirs names.
RUN groupadd --system --gid 10001 pragmatic && useradd --system --create-home --uid 10001 --gid 10001 pragmatic
WORKDIR /workspace/pragmatic-hive-agent

FROM runtime AS pragmatic-hive-agent
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=provisioning-tools /tools/helm /usr/local/bin/helm
COPY --from=build /workspace/pragmatic-hive-agent/package.json /workspace/pragmatic-hive-agent/package.json
COPY --from=build /workspace/pragmatic-hive-agent/node_modules /workspace/pragmatic-hive-agent/node_modules
COPY --from=build /workspace/pragmatic-hive-agent/dist /workspace/pragmatic-hive-agent/dist
COPY --from=build /workspace/pragmatic-hive-agent/assets/run-image /workspace/pragmatic-hive-agent/assets/run-image
ARG COMPONENT_DIGEST
COPY --from=component /component/component.json /pragmatic/component.json
LABEL ai.pragmatic-tech.component.digest=$COMPONENT_DIGEST
USER 10001
ENTRYPOINT ["node", "dist/bin/pragmatic-agentd.js"]
