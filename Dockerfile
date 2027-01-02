# syntax=docker/dockerfile:1

# Stage 1: build the Intercept Console (web/dist).
FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# Stage 2: FastAPI runtime.
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8080 \
    SWITCHBOARD_DB_PATH=/data/switchboard9.sqlite
WORKDIR /app

RUN groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --no-create-home app \
    && mkdir -p /data \
    && chown app:app /data

COPY requirements.txt ./
RUN pip install -r requirements.txt

COPY server/ ./server/
COPY audio/ ./audio/
COPY --from=web /web/dist ./web/dist

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/api/health' % os.getenv('PORT','8080'), timeout=4)"]

# The server always runs as the unprivileged "app" user. Fly.io and Render mount
# volumes over /data at run time, often owned by root, so the entrypoint fixes
# ownership of the mount and then drops privileges before starting anything.
ENTRYPOINT ["sh", "-c", "if [ \"$(id -u)\" = 0 ]; then chown -R app:app /data && exec setpriv --reuid=app --regid=app --init-groups -- \"$@\"; fi; exec \"$@\"", "--"]

# Keep exactly ONE worker. ConsoleLiveHub (server/relay.py) fans out /ws/relay
# events to /ws/console subscribers, and tracks active calls, in process memory.
# A second worker or machine would leave consoles blind to calls held elsewhere.
CMD ["sh", "-c", "exec uvicorn server.app:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1 --proxy-headers --forwarded-allow-ips='*'"]
