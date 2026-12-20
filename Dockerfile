# syntax=docker/dockerfile:1

# ---- build ------------------------------------------------------------------
# The base image is pinned by digest (Dependabot refreshes it weekly): a tag can be moved, a digest cannot.
FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No install scripts: a dependency must not run code at build time (the hub needs none of them).
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# ---- runtime ----------------------------------------------------------------
FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS runtime
ENV NODE_ENV=production
# pg_dump / pg_restore for database backups, from the PostgreSQL apt repository: they must be at
# least the server's major version (PostgreSQL 17 on Render), newer than Debian's own. The
# repository's signing key is kept in the repo (docker/apt.postgresql.org.asc, fingerprint
# B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8) instead of downloaded at build time: no curl in
# the image, and a swapped key on the web cannot sign what gets installed.
ARG PG_MAJOR=17
COPY docker/apt.postgresql.org.asc /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && . /etc/os-release \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "postgresql-client-${PG_MAJOR}" \
 && rm -rf /var/lib/apt/lists/* \
 # The hub never runs npm, npx or corepack: without them the image has fewer packages to patch and
 # nothing that installs code at runtime.
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
# The app's files belong to root and are read-only for the `node` user it runs as: a compromised
# process cannot rewrite its own code. It writes only to /tmp (backups), so the container also runs
# with a read-only root filesystem (CI checks it with `docker run --read-only`).
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY package.json ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]
