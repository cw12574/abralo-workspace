# The Abralo relay. Build Abralo first (pnpm build), then from the repository root:
#   docker build -f packages/relay/Dockerfile -t abralo-relay .
#   docker run -p 8080:8080 -v relay-data:/data abralo-relay
FROM node:24-alpine
WORKDIR /app
RUN npm init -y >/dev/null && npm pkg set type=module && npm install --omit=dev better-sqlite3@12.11.1
COPY dist/service/packages/relay/src/*.js ./
COPY packages/relay/public ./public
ENV RELAY_DATABASE=/data/relay.db
ENV PORT=8080
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "main.js"]
