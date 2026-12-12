# dts-probe container: Node and one small WebSocket library. Read-only, no key, no account.
FROM node:22-alpine
WORKDIR /app
COPY package.json .
RUN npm install --omit=dev --no-audit --no-fund
COPY probe.mjs race.mjs .
EXPOSE 8080
CMD ["node", "probe.mjs"]
