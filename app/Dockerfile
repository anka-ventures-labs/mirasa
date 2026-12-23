# syntax=docker/dockerfile:1
# Standalone container recipe for AWS ECS / EC2 cutover (§2.8).
# Build from the repository root (`docker build -f app/Dockerfile .`) so `contracts/`
# is available alongside `app/` for build-time schema/copy imports.

FROM node:22-alpine AS base
WORKDIR /repo/app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS deps
COPY app/package.json app/package-lock.json* ./
COPY app/vendor/sdk ./vendor/sdk
RUN npm ci

FROM base AS builder
COPY --from=deps /repo/app/node_modules ./node_modules
COPY contracts /repo/contracts
COPY app /repo/app
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /repo/app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3110

RUN addgroup -S mirasa && adduser -S mirasa -G mirasa
COPY --from=builder --chown=mirasa:mirasa /repo/contracts /repo/contracts
COPY --from=builder --chown=mirasa:mirasa /repo/app/.next/standalone/app ./
COPY --from=builder --chown=mirasa:mirasa /repo/app/.next/static ./.next/static
COPY --from=builder --chown=mirasa:mirasa /repo/app/public ./public
COPY --from=builder --chown=mirasa:mirasa /repo/app/database ./database
COPY --from=builder --chown=mirasa:mirasa /repo/app/scripts ./scripts

USER mirasa
EXPOSE 3110
CMD ["node", "server.js"]
