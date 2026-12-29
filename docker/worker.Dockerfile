# The Scan worker (scan-storage-spec §3.1): Payload's own code and config, running only
# the jobs on the `scans` queue. glibc base, so gltfpack and Playwright can be added (#34).
FROM node:22.23.5-bookworm-slim

WORKDIR /app
# .npmrc sets legacy-peer-deps, which the lockfile was written with.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .

# Checks the queue every 10 s. Files are downloaded to the container's own temp disk.
CMD ["npm", "run", "worker"]
