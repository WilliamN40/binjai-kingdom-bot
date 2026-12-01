# A group's workbench: its own long-lived Linux machine, one container per group, created and
# managed by the sandbox runner when SANDBOX_BACKEND=workbench (see ../runner.mjs).
#
# Commands run here as root and may apt-get install anything or leave services running. That is
# safe only because of what surrounds the container: the gVisor runtime (runsc) gives it its own
# kernel, and the host firewall (deploy/workbench-firewall.sh) lets its network reach the public
# internet only. The runner refuses to run commands if that firewall is missing.
#
# Build (on the host that runs the bot):
#   docker compose --profile image build workbench-image
# Running workbenches pick up a new build the next time their group is idle.
# Debian 13: Lightpanda's arm64 build needs glibc 2.38, which Debian 12 does not have.
FROM node:24-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LIGHTPANDA_DISABLE_TELEMETRY=true \
    LIGHTPANDA_DISABLE_CORE_DUMP=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini bash coreutils findutils procps psmisc grep sed gawk bc file jq sqlite3 zip unzip less \
      ca-certificates curl wget gnupg git openssh-client \
      python3 python3-pip python3-venv python3-dateutil python3-requests \
      python3-pandas python3-matplotlib python3-openpyxl python3-docx python3-pypdf \
      poppler-utils ffmpeg imagemagick fonts-dejavu-core chromium \
 && rm -rf /var/lib/apt/lists/*

# GitHub CLI, from GitHub's own package repository
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# Lightpanda: a light headless browser (runs JavaScript, no rendering) for most pages that need
# one, at a fraction of Chromium's CPU and memory; Chromium stays for what it cannot do. A pinned
# release, checked against its published SHA-256. Its usage telemetry is off (ENV above).
ARG LIGHTPANDA_VERSION=1.0.6
ARG TARGETARCH
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && case "$arch" in \
      arm64) file=lightpanda-aarch64-linux; sum=26e0042a52f493d8cc1b04faef42aea9b46bef9ccfcc86170098bd330c19a890 ;; \
      amd64) file=lightpanda-x86_64-linux;  sum=a9bff4c0b8498433cd16d8165a5e5b47181e5690d4c8e1f011d601f1f2e8a467 ;; \
      *) echo "no Lightpanda build for $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/lightpanda "https://github.com/lightpanda-io/browser/releases/download/${LIGHTPANDA_VERSION}/${file}" \
 && echo "${sum}  /usr/local/bin/lightpanda" | sha256sum -c - \
 && chmod 755 /usr/local/bin/lightpanda \
 && lightpanda version

# ntubus: live NTU campus shuttle buses, as a command for scripts and hooks and as an MCP
# server for the secretary (ntubus mcp). One file, no dependencies.
COPY ntubus/ntubus.mjs /opt/ntubus/ntubus.mjs
RUN chmod 755 /opt/ntubus/ntubus.mjs && ln -s /opt/ntubus/ntubus.mjs /usr/local/bin/ntubus

WORKDIR /work

# tini reaps the background processes that commands leave behind; the container itself just waits.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
