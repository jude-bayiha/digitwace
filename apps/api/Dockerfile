FROM node:22.23.1-alpine3.23 AS workspace
WORKDIR /app
COPY package.json ./
RUN corepack enable && corepack install
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/

FROM workspace AS dependencies
RUN --mount=type=cache,id=digitwace-pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --store-dir /pnpm/store --frozen-lockfile

FROM dependencies AS build
COPY apps/api/tsconfig.json apps/api/prisma.config.ts ./apps/api/
COPY apps/api/prisma ./apps/api/prisma
COPY apps/api/src ./apps/api/src
RUN pnpm build

FROM build AS migrate
WORKDIR /app/apps/api
CMD ["pnpm", "migrate"]

FROM workspace AS production-dependencies
RUN --mount=type=cache,id=digitwace-pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --store-dir /pnpm/store --frozen-lockfile --prod

FROM node:22.23.1-alpine3.23 AS runtime
ENV NODE_ENV=production
WORKDIR /app/apps/api
COPY --from=production-dependencies /app/node_modules /app/node_modules
COPY --from=production-dependencies /app/apps/api/node_modules ./node_modules
COPY --from=build /app/apps/api/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]

FROM runtime AS gateway-test
COPY api/gateway.js /app/api/gateway.js
COPY apps/api/test/serve-gateway.cjs ./serve-gateway.cjs
CMD ["node", "serve-gateway.cjs"]

FROM build AS verify
WORKDIR /app/apps/api
COPY apps/api/test ./test
CMD ["node", "--test", "test/payments.e2e.test.cjs"]
