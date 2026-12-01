# Cross-chain ops services. Build from the repository root:
#   docker compose -f ops/docker-compose.yml build
# The image carries the code, the registry and the committed deployment
# manifests; secrets come only from the env files on the server.
FROM node:22-slim

WORKDIR /app
# dependencies live in /app/node_modules so both ops/src and
# deploy/crosschain/registry.ts (which requires ethers) resolve them
COPY ops/package.json ops/package-lock.json ./
COPY ops/.npmrc ./
COPY ops/vendor vendor
RUN npm ci --ignore-scripts && npm cache clean --force

COPY ops/tsconfig.json ops/tsconfig.json
COPY ops/src ops/src
# ops/scripts is deliberately NOT copied. It holds only extract-errors.js, the
# dev-time generator that wrote the committed ops/src/errors.json, and it needs
# artifacts/, which the image does not carry - so it could never run here. The
# generated errors.json is in ops/src, which is copied. test/image-smoke.cjs
# asserts this directory is absent, alongside .env, .git and the key files.
COPY deploy/crosschain/registry.ts deploy/crosschain/registry.ts
COPY deploy/crosschain/native-registry.ts deploy/crosschain/native-registry.ts
# The build context includes each deployed network's crosschain.json. Runtime
# selection validates the manifest for every explicitly configured network.
COPY deployments/ deployments/

ENV NODE_ENV=production \
    TRANSFER_INDEX_FILE=/data/transfer-index.json \
    INDEXER_DB=/data/indexer.sqlite
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /app/ops
ENTRYPOINT ["node", "--require", "/app/node_modules/ts-node/register/transpile-only"]
