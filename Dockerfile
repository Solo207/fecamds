FROM node:20-alpine
WORKDIR /app

# Install dependencies first so Docker caches this layer
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server.js ./
COPY public ./public

# Session file lives here; mount a volume on /data to survive redeploys
RUN mkdir -p /data && chown -R node:node /data /app
ENV NODE_ENV=production \
    PORT=3000 \
    STORE_FILE=/data/birthday-sessions.json
USER node

EXPOSE 3000
CMD ["node", "server.js"]
