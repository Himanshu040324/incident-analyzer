# One image for the three Node processes; the compose file picks the command
# (api | indexer | detector). Build context is the repo root because the backend reads
# topology.json from there.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/src ./src
COPY topology.json /app/topology.json
USER node
EXPOSE 4000
# exec form + `node` as PID 1 so SIGTERM from `docker stop` reaches the shutdown handler
CMD ["node", "src/apps/api.js"]
