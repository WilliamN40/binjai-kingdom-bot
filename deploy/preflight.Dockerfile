# Pre-flight test image for self-deploys (see deploy.sh, "auto" requests).
#
# Built by the host from a plain copy of the exact commit that is about to go live, and run
# with no network, no secrets and no capabilities: typecheck, the full test suite and the
# production build must all pass before the running bot is touched.
FROM node:24-bookworm-slim
# git + python3: the deploy script's own tests drive deploy.sh against a scratch repository.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 \
 && rm -rf /var/lib/apt/lists/*
# Everything as the node user from the start: a `chown -R` after `COPY . .` rewrote all of
# node_modules on every deploy (about a minute), even when the dependencies came from the cache.
WORKDIR /app
RUN chown node:node /app
USER node
ENV HOME=/tmp
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY --chown=node:node . .
CMD ["sh", "-c", "npm run typecheck && npm test && npm run build"]
