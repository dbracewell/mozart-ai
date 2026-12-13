# Mozart's agent image (docs/02-architecture.md, "Execution"): the harness CLIs Mozart runs in a
# container per run, pinned to the versions the adapters were tested with. Build it with
# `mozart image build`; the tag is execution.image (default mozart-agent:1).
#
# Mozart runs it as the host user (docker run --user), mounts the story's worktree, the repository's
# .git and the run directory at their host paths, and a per-run home at /home/mozart. Nothing secret
# is in the image: Claude Code gets CLAUDE_CODE_OAUTH_TOKEN at run time, Codex a copy of auth.json.
FROM node:26-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.346
ARG CODEX_VERSION=0.167.2

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep procps python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-fund --no-audit \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force

# Any uid can use the home Mozart mounts; git trusts the mounted repositories whoever owns them.
RUN mkdir -p /home/mozart && chmod 1777 /home/mozart \
 && git config --system safe.directory '*' \
 && git config --system user.name "Mozart agent" \
 && git config --system user.email "mozart-agent@localhost"
ENV HOME=/home/mozart

LABEL org.opencontainers.image.title="mozart-agent" \
      mozart.claude-code="${CLAUDE_CODE_VERSION}" \
      mozart.codex="${CODEX_VERSION}"
