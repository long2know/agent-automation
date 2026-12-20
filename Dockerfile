FROM node:24-trixie-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
RUN npm ci
COPY tsconfig.json tsconfig.server.json vite.config.ts ./
COPY server/ ./server/
COPY shared/ ./shared/
COPY web/ ./web/
RUN npm run build && npm prune --omit=dev

FROM base AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 TMPDIR=/home/node
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations/ ./migrations/
COPY LICENSE THIRD_PARTY_NOTICES ./
RUN install -d -o node -g node -m 0700 /app/.copilot-runtime /data
USER node
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD ["node", "dist/server/probe.js", "/health"]
CMD ["node", "dist/server/index.js"]
