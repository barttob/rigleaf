FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages packages
RUN npm ci --ignore-scripts
COPY src src
RUN npx esbuild editor=src/editor/main.ts export-worker=src/editor/export-worker.ts --bundle --format=esm --target=es2023 --minify --outdir=.proof

FROM nginx:alpine
WORKDIR /usr/share/nginx/html
COPY --from=build /app/.proof .proof
COPY editor editor
COPY logo.svg .
COPY examples/kitchen/kitchen.rigleaf-project.json examples/kitchen/
RUN echo '<meta http-equiv="refresh" content="0;url=/editor/">' > index.html
