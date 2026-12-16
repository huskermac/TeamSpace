# One image for both Railway services:
#   web    -> node server.js        (default CMD)
#   worker -> node dist/worker.mjs  (start command set in .railway/railway.ts)
# Both run `node dist/release.mjs` (migrations + first school) as their pre-deploy step;
# the worker adds --skip-app-password.

FROM node:24-bookworm-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# --- 1. Install dependencies (cached unless package files change) ------------------
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# --- 2. Build the web app and the worker/script bundles -----------------------------
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Clerk's publishable key is public and is baked into the browser bundle at build
# time, so Railway must pass it as a build argument (declared here).
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
ARG NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
RUN npm run build

# --- 3. Native packages the worker loads at run time (see scripts/build-node.mjs) --
# Installed on their own, at the exact versions in package-lock.json, so the
# runtime image carries just these two instead of every dependency.
FROM base AS worker-native
WORKDIR /native
COPY package-lock.json ./lock.json
RUN node -e "const p=require('./lock.json').packages; \
      console.log(['sharp','heic-convert'].map(n=>n+'@'+p['node_modules/'+n].version).join(' '))" > pkgs \
 && rm lock.json && npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund $(cat pkgs) \
 && node -e "require('sharp')" && node -e "require('heic-convert')"

# --- 4. Small runtime image: no source, no dev dependencies -------------------------
FROM base AS runner
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=worker-native --chown=node:node /native/node_modules ./dist/node_modules
COPY --from=build --chown=node:node /app/drizzle ./drizzle
USER node
EXPOSE 3000
CMD ["node", "server.js"]
