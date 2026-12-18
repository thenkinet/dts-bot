# PR #219: engine stability test container. Node only (its built-in WebSocket), no package, no key, no account.
FROM node:22-alpine
WORKDIR /app
COPY stability.mjs .
EXPOSE 8080
CMD ["node", "stability.mjs"]
