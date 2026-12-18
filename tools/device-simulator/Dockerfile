# Virtual device fleet for demos. Build from the repository root:
#   docker build -f tools/device-simulator/Dockerfile .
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

COPY tools/device-simulator tools/device-simulator
RUN pnpm nx build device-simulator \
  && cd dist/tools/device-simulator \
  && echo "{\"private\":true,\"dependencies\":{\"mqtt\":\"$(node -p "require('/workspace/node_modules/mqtt/package.json').version")\"}}" > package.json

FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production
# The control page must accept connections from outside the container.
ENV OTA_AGENT_CONTROL_HOST=0.0.0.0

COPY --from=build /workspace/dist/tools/device-simulator ./
# Only versions published at least 7 days ago: a just-published release (still propagating, or
# a compromised publish not yet pulled) is never picked up.
RUN npm install --omit=dev --no-audit --no-fund \
    --before "$(date -u -d @$(($(date +%s) - 604800)) +%Y-%m-%dT%H:%M:%SZ)" \
  && mkdir -p /var/lib/device-simulator \
  && chown node:node /var/lib/device-simulator

# Each device's private key and certificate; mount a volume here so they survive restarts.
ENV OTA_AGENT_CREDENTIALS_DIR=/var/lib/device-simulator

USER node

EXPOSE 3010

ENTRYPOINT ["node", "src/ota-agent.js"]
