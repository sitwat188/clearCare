# ---- build ----
    FROM node:22-bookworm-slim AS build
    WORKDIR /app
    RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
    COPY package*.json ./
    COPY prisma ./prisma
    RUN npm ci
    COPY . .
    RUN npx prisma generate && npm run build
    
    # ---- run ----
    FROM node:22-bookworm-slim
    WORKDIR /app
    RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
    ENV NODE_ENV=production
    COPY --from=build /app/package*.json ./
    COPY --from=build /app/node_modules ./node_modules
    COPY --from=build /app/dist ./dist
    COPY --from=build /app/prisma ./prisma
    EXPOSE 3000
    # run database migrations, then start the API
    CMD ["sh", "-c", "npx prisma migrate deploy && node dist/src/main"]