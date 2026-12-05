FROM oven/bun:1.3.14
WORKDIR /app

# The UI and the service share one install. The image build produces the
# page; the container only runs it.
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --cwd apps/desktop/ui build

ENV STRATA_WEB=1 \
    STRATA_HOST=0.0.0.0 \
    STRATA_PORT=7700 \
    STRATA_DB=/data/events.db \
    STRATA_POLICY=/data/policy.json \
    STRATA_DESKTOP_DIR=/data \
    STRATA_UI_DIR=/app/apps/desktop/ui/dist

VOLUME /data
EXPOSE 7700

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:7700/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["bun", "run", "packages/service/src/index.ts"]
