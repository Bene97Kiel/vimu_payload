# The Scan worker (scan-storage-spec §3.1): Payload's own code and config, running only
# the jobs on the `scans` queue, plus the native gltfpack for the Preview and Playwright's
# Chromium for the Poster (#34). glibc base, so both run as shipped; the Node pin stays.
FROM node:22.23.5-bookworm-slim

# Native gltfpack from meshoptimizer's GitHub release, pinned and checked.
ARG GLTFPACK_VERSION=1.3
ARG GLTFPACK_SHA256=0666d9dc40d60fe5b9a45f3fc24f8e6ca87112974bd5de9ca57152aa13d06017
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && curl -fsSL -o /tmp/gltfpack.zip \
    "https://github.com/zeux/meshoptimizer/releases/download/v${GLTFPACK_VERSION}/gltfpack-ubuntu.zip" \
  && echo "${GLTFPACK_SHA256}  /tmp/gltfpack.zip" | sha256sum -c - \
  && unzip -j /tmp/gltfpack.zip gltfpack -d /usr/local/bin \
  && chmod +x /usr/local/bin/gltfpack \
  && rm /tmp/gltfpack.zip \
  && apt-get purge -y curl unzip \
  && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/* \
  && gltfpack -v

WORKDIR /app
# .npmrc sets legacy-peer-deps, which the lockfile was written with.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund

# The Chromium build that matches the pinned playwright package, with its system libraries.
# Headless shell only: the worker never opens a window. WebGL runs in software (SwiftShader).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright install --with-deps --only-shell chromium \
  && rm -rf /var/lib/apt/lists/*

COPY . .

# Checks the queue every 10 s. Files are downloaded to the container's own temp disk.
CMD ["npm", "run", "worker"]
