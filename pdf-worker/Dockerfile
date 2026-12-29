FROM node:22-bookworm-slim AS build
ENV NODE_ENV=development
WORKDIR /app/pdf-worker
COPY pdf-worker/package.json pdf-worker/package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY tsconfig.json /app/tsconfig.json
COPY lib /app/lib
COPY types /app/types
COPY public /app/public
COPY pdf-worker/tsconfig.json ./tsconfig.json
COPY pdf-worker/scripts ./scripts
COPY pdf-worker/src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app/pdf-worker
COPY pdf-worker/package.json pdf-worker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/pdf-worker/dist ./dist
EXPOSE 10000
CMD ["node", "dist/server.cjs"]
