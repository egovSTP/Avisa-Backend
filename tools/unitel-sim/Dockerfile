# Unitel A2P SMS simulator: local development only, never deployed.
# Built by infra/docker-compose.yml with the repository root as context, so that
# npm ci can use the root package-lock.json (the simulator is an npm workspace).
FROM node:26-alpine

WORKDIR /app
COPY package.json package-lock.json ./
COPY tools/unitel-sim/package.json tools/unitel-sim/
# Every simulator package is a devDependency (so none reaches the Avisa image): keep dev.
RUN npm ci --workspace @avisa/unitel-sim --include-workspace-root=false \
      --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force

COPY tools/unitel-sim/ tools/unitel-sim/

WORKDIR /app/tools/unitel-sim
ENV NODE_ENV=production SIM_PORT=4010
EXPOSE 4010
USER node
CMD ["node", "--import", "tsx", "server.ts"]
