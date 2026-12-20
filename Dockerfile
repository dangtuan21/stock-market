# One Dockerfile for all three services: docker build --build-arg SERVICE=price-service .
FROM node:22-alpine
ARG SERVICE
ENV NODE_ENV=production SERVICE=${SERVICE}
WORKDIR /app

# Install only what this service needs (npm workspaces).
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY services/${SERVICE}/package.json services/${SERVICE}/
RUN npm ci --omit=dev -w shared -w services/${SERVICE} && npm cache clean --force

COPY shared shared
COPY services/${SERVICE} services/${SERVICE}

WORKDIR /app/services/${SERVICE}
USER node
CMD ["node", "src/index.js"]
