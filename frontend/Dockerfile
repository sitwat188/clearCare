# ---- build ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json .npmrc ./
# The GitHub Packages login comes from the builder's own ~/.npmrc, mounted as a build secret only for this step:
#   docker build --secret id=npmrc,src=$HOME/.npmrc ...
# It is never copied into the image.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci
COPY . .
ARG VITE_API_BASE_URL
ARG VITE_CONNECT_API_URL
ARG VITE_ENCRYPTION_KEY
ARG VITE_FASTEN_PUBLIC_ID
ARG VITE_HIDE_BUILT_IN_EPIC
RUN npm run build

# ---- serve ----
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
