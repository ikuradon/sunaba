# syntax=docker/dockerfile:1
FROM node@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 AS node

FROM node AS atproto-build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /upstream
COPY --from=atproto package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN corepack enable && corepack install && pnpm fetch
COPY --from=atproto / ./
COPY package.json /tmp/sunaba-package.json
COPY pack-atproto.mjs /tmp/pack-atproto.mjs
# Use the upstream build sequence with its unchanged workspace and lock.
RUN pnpm install --offline --frozen-lockfile && node /tmp/pack-atproto.mjs

FROM scratch AS atproto-packages
COPY --from=atproto-build /vendor/ /

FROM node AS dependencies
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app/services/sunaba-appview
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --from=atproto-packages / ./vendor/
RUN corepack enable && corepack install && pnpm install --prod --frozen-lockfile

FROM node AS runtime
RUN apk add --no-cache dumb-init
RUN apk add --no-cache runit
ENTRYPOINT ["dumb-init", "--"]
ENV NODE_ENV=production PORT=3000
WORKDIR /app/services/sunaba-appview
COPY package.json ./
COPY --from=dependencies /app/services/sunaba-appview/node_modules/ ./node_modules/
EXPOSE 3000
USER node

FROM runtime AS api
COPY --chown=node:node entrypoints/api.mjs ./
CMD ["node", "--heapsnapshot-signal=SIGUSR2", "--enable-source-maps", "--import=@atproto/bsky/telemetry", "api.mjs"]

FROM runtime AS ingest
COPY --chown=node:node workers/ ./
CMD ["node", "dataplane.mjs"]
