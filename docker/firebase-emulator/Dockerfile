# syntax=docker/dockerfile:1
# Firebase Auth emulator for local development (docker-compose.yml service
# `firebase`). There is no official Google image, so: Node + pinned firebase-tools.
# The Auth emulator is written in Node, so no JRE is needed for `--only auth`.
FROM node:22-slim

ARG FIREBASE_TOOLS_VERSION=15.37.0
RUN npm install -g firebase-tools@${FIREBASE_TOOLS_VERSION} \
  && npm cache clean --force \
  # Bake the emulator UI into the image instead of downloading it on every start.
  && firebase setup:emulators:ui

COPY entrypoint.sh /usr/local/bin/firebase-emulator
RUN mkdir -p /data
WORKDIR /srv/firebase
ENV FIREBASE_PROJECT_ID=demo-condor
EXPOSE 9099 4000
HEALTHCHECK --interval=2s --timeout=3s --retries=30 \
  CMD node -e "fetch('http://127.0.0.1:9099/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["firebase-emulator"]
