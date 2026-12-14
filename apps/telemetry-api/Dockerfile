# Build from the repository root:
#   docker build -f apps/telemetry-api/Dockerfile .
FROM node:22-alpine AS build

WORKDIR /workspace

ENV CI=true
ENV NX_DAEMON=false
ENV HUSKY=0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN corepack enable

COPY package.json pnpm-lock.yaml .npmrc nx.json tsconfig.base.json ./
# Same steps in every Node image, so the installed packages are built once and shared.
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY libs libs
COPY apps/telemetry-api apps/telemetry-api
# Writes the bundle plus a package.json and lockfile listing only the packages it uses. The
# generated list misses tslib (TypeScript's runtime helpers), so add it at the repo's version.
RUN pnpm nx build telemetry-api \
  && cd dist/apps/telemetry-api \
  && npm pkg set "dependencies.tslib=$(node -p "require('/workspace/node_modules/tslib/package.json').version")" \
  && pnpm install --lockfile-only --ignore-scripts

FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3002
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN corepack enable

COPY --from=build /workspace/dist/apps/telemetry-api ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

USER node

EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3002/health || exit 1

CMD ["node", "main.js"]
