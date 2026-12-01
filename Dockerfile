FROM node:26-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY astro.config.mjs ./
COPY src ./src
COPY public ./public
RUN npm run build

FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && install -d -m 700 -o 999 -g 999 /wallet-data \
    && install -m 600 -o 999 -g 999 /dev/null /wallet-data/.volume
COPY server ./server
COPY src/lib/kotia.mjs ./src/lib/kotia.mjs
USER 999:999
EXPOSE 4321
CMD ["node", "server/index.mjs"]
