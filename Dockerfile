FROM oven/bun:1.4.4-alpine
WORKDIR /app

COPY src ./src
COPY static ./static
COPY package.json tsconfig.json ./

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=2 \
    CMD wget -q --spider "http://127.0.0.1:${PORT:-8787}/api/status" || exit 1

LABEL maintainer="Tam Thai"
LABEL description="Unified live timeline reader for X and Threads"
LABEL org.opencontainers.image.source="https://github.com/hoangtamthai/yafeed"

CMD ["bun", "src/server.ts"]
