# One Dockerfile for all three services: docker build --build-arg SERVICE=price-service .
FROM node:22-alpine
ARG SERVICE
ENV NODE_ENV=production SERVICE=${SERVICE}
WORKDIR /app

# Install only what this service needs (npm workspaces).
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node shared/package.json shared/
COPY --chown=node:node services/${SERVICE}/package.json services/${SERVICE}/
RUN npm ci --omit=dev -w shared -w services/${SERVICE} && npm cache clean --force

# Every COPY uses --chown so the non-root `node` user can read the files even
# when they are only readable by their owner on the host (e.g. mode 600).
COPY --chown=node:node shared shared
COPY --chown=node:node services/${SERVICE} services/${SERVICE}

WORKDIR /app/services/${SERVICE}
USER node
CMD ["node", "src/index.js"]
