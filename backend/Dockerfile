FROM node:20-alpine AS base
WORKDIR /app

# Dev stage
FROM base AS dev
RUN apk add --no-cache openssl
COPY package*.json ./
RUN npm install
COPY prisma ./prisma/
RUN npx prisma generate
COPY . .
CMD ["npm", "run", "dev"]

# Prod stage
FROM base AS prod
RUN apk add --no-cache openssl
COPY package*.json ./
RUN npm install --omit=dev
COPY prisma ./prisma/
RUN npx prisma generate
COPY . .
CMD ["npm", "start"]
