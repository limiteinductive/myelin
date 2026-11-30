# Myelin in one container: the Node server, the built web app, and Caddy for HTTPS.
# `myelin deploy <host>` sends this directory to the host over SSH and builds it there.

FROM node:26.13.0-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/cli/package.json packages/cli/
RUN npm ci --no-audit --no-fund
COPY packages packages
COPY design design
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM caddy:2.11.7 AS caddy

FROM node:26.13.0-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy
COPY --from=build /app /app
COPY deploy/Caddyfile deploy/entrypoint.sh /app/deploy/
RUN chmod 755 /app/deploy/entrypoint.sh /app/packages/cli/dist/main.js \
 && ln -s /app/packages/cli/dist/main.js /usr/local/bin/myelin
ENV NODE_ENV=production \
    HOME=/tmp/home \
    XDG_DATA_HOME=/data \
    XDG_CONFIG_HOME=/tmp/config \
    MYELIN_DATA=/data/myelin
VOLUME /data
EXPOSE 80 443 443/udp
LABEL app=myelin
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
