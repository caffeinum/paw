#!/bin/sh
# Installed as /usr/local/bin/nats-server by the Dockerfile (see the comment there).
for arg in "$@"; do
  if [ "$arg" = "-c" ]; then
    exec @BUNDLED_NATS_SERVER@ "$@" --http_port "${NATS_MONITOR_PORT:?}"
  fi
done
exec @BUNDLED_NATS_SERVER@ "$@"
