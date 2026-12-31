FROM node:24.22.2-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS deps
WORKDIR /app
COPY package*.json ./
COPY scripts/install-hooks.mjs scripts/git-utils.mjs ./scripts/
RUN npm ci --omit=dev && npm cache clean --force
FROM node:24.22.2-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS runner
WORKDIR /app
RUN apk add --no-cache 7zip flock && /usr/bin/7z i >/dev/null && flock --version
ENV NODE_ENV=production PORT=5000
COPY --from=deps /app/node_modules ./node_modules
COPY --chown=node:node . .
USER node
EXPOSE 5000
ENTRYPOINT ["sh", "/app/scripts/with-writer-lock.sh"]
CMD ["node", "app.js"]
