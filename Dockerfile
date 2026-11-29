FROM node:24-alpine

WORKDIR /app

# No env file goes into the image: settings and secrets come from the server
# when the container starts (docker compose `env_file:`), so one image serves
# any store and a pushed image holds no secrets. See .dockerignore.

# MongoDB Database Tools (mongodump / mongorestore) for Config > Data backup,
# restore and reset, from the image's own Alpine (100.14, current MongoDB)
RUN apk add --no-cache mongodb-tools \
 && mongodump --version | head -1

COPY package.json .
COPY package-lock.json .
COPY .npmrc .

# Exactly what the lock file records, without dev tools (nodemon)
RUN npm ci --omit=dev

COPY . .

# Backups (Config > Data) are written here; mount a volume on it to keep them
VOLUME /app/backups

EXPOSE 3030

CMD ["npm", "start"]
