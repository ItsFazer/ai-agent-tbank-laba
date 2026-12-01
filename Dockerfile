FROM node:24-bookworm-slim

WORKDIR /home/node
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci --omit=dev

COPY --chown=node:node src/ ./src/
COPY --chown=node:node migrations/ ./migrations/
