# syntax=docker/dockerfile:1

# ---- builder: full deps (incl. dev) + compile TypeScript -------------------
FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# ---- deps: production-only node_modules, built natively for this image ----
FROM node:24-slim AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime: slim image, no build tooling, non-root user -----------------
FROM node:24-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public

# multer writes here at request time (uploads/avatars); create it now so the
# non-root user below owns it instead of hitting EACCES on first upload.
RUN mkdir -p uploads/avatars && chown -R node:node /app

USER node

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
