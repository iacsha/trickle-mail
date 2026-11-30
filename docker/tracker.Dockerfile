# trickle-mail tracker: open pixel, signed click redirects, unsubscribe page.
# Standard library only. Build from the repository root:
#   docker build -f docker/tracker.Dockerfile -t trickle-tracker .
FROM oven/bun:1.3.14-alpine

RUN mkdir -p /data && chown bun:bun /data
WORKDIR /app
COPY --chown=bun:bun src/token.ts ./src/token.ts
COPY --chown=bun:bun server/ ./server/
USER bun

ENV NODE_ENV=production HOST=0.0.0.0 PORT=8084 TRACK_DB_PATH=/data/tracker.db
EXPOSE 8084
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:8084/healthz || exit 1

CMD ["bun", "run", "server/index.ts"]
