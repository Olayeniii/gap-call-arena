FROM node:22-alpine

WORKDIR /app
COPY --chmod=644 server.mjs ./server.mjs

ENV NODE_ENV=production
ENV PORT=8080
ENV DATA_DIR=/data

USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
