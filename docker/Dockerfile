# syntax=docker/dockerfile:1
#
# Self-hosted Groundtruth: serves a built atlas (pages, Markdown, llms.txt, snapshots, and the
# MCP endpoint) from /data, behind a bearer token / browser sign-in. /healthz stays open.
#
#   docker build -f docker/Dockerfile -t groundtruth .
#   docker run -d -p 4321:4321 -e GROUNDTRUTH_TOKEN="$(openssl rand -hex 32)" \
#     -v "$PWD/dist:/data:ro" groundtruth
#
# Build the atlas in CI (or locally) with `grt build --out dist`, then mount or copy it to /data.
# The image also runs any other command: `docker run --rm groundtruth --help`.

FROM node:24-alpine AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile \
 && pnpm build \
 && pnpm --filter ./packages/cli deploy --prod --legacy /app

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 4321
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:4321/healthz || exit 1
ENTRYPOINT ["node", "/app/bin/grt.js"]
CMD ["serve", "--dir", "/data", "--port", "4321", "--host", "0.0.0.0", "--require-auth"]
