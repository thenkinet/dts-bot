# dts-probe container: Node only, one read-only script. No key, no account.
FROM node:22-alpine
WORKDIR /app
COPY probe.mjs .
EXPOSE 8080
CMD ["node", "probe.mjs"]
