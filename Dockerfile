FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914

# Install curl for health checks
RUN apk add --no-cache curl git

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .

EXPOSE 4000

# node runs as PID 1 (owner direction 2026-12-31, proposal D): SIGTERM from `docker stop` reaches the service
# directly and the container exits when node exits, without depending on npm forwarding the signal. Built from this
# Dockerfile, `npm start` as PID 1 also stopped in 0 s (2026-12-31); a simulation image with npm took about 4 s.
# node does not reap zombies as PID 1; the service starts no child processes. Same command as `npm start`.
CMD ["node", "bin/account-service.js"]