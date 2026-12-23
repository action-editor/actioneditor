# syntax=docker/dockerfile:1

# The Action Editor site in a container: the editor for anyone who opens it,
# with no account and no keys, and accounts once the container is given your
# own Supabase project's keys (docs/developers/run-your-own-site.md lists them).
#
#   docker run -p 3000:3000 ghcr.io/action-editor/action-editor
#   docker run -p 3000:3000 --env-file .env.local ghcr.io/action-editor/action-editor
#
# or built from a clone (the build needs the network and about 8 GB of memory):
#
#   docker build -t action-editor .
#
# Settings are read when the container starts, the PUBLIC_* ones too
# (AE_RUNTIME_PUBLIC_ENV below; lib/env/public-env.ts), so one image serves
# any install and no key is ever built into it.
#
# What the build leaves out is in Dockerfile.dockerignore. The root
# .dockerignore belongs to the worker images, which send only their own folders.

ARG NODE_VERSION=22

# ---- build: install, fetch the editor's vendored files, build the site ----
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app

# pnpm, at the version package.json names (`packageManager`).
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile

# The editor's and the models' vendored files, fetched into public/.
RUN pnpm assets

# The browser reads PUBLIC_* settings from the page the server writes, so they
# are the container's when it starts and not this build's.
ENV AE_RUNTIME_PUBLIC_ENV=1
# Names this build's copy of the files under public/ for browser caches.
# Unset, the build uses the time it ran.
ARG PUBLIC_ASSET_VERSION
# Node's default heap is too small for this build.
RUN NODE_OPTIONS=--max-old-space-size=6144 pnpm build:start

# ---- run: the built server and the files it serves, nothing else ----
FROM node:${NODE_VERSION}-bookworm-slim
LABEL org.opencontainers.image.title="Action Editor" \
      org.opencontainers.image.description="The open-source video editor your AI can run: the web app, served by Node." \
      org.opencontainers.image.source="https://github.com/action-editor/actioneditor" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /app/.output ./.output
USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
