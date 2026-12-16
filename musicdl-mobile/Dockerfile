# 声轨 · musicdl 手机版后端镜像
# 构建上下文必须是同时包含 musicdl-mobile/ 与 musicdl/ 的上级目录，例如：
#   docker build -f musicdl-mobile/Dockerfile -t musicdl-mobile .
# 或直接用同目录的 docker-compose.yml（已配好上下文）。
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOST=0.0.0.0 \
    PORT=8765 \
    MUSICDL_REPO=/app/musicdl \
    MUSICDL_DOWNLOAD_DIR=/app/musicdl-mobile/downloads

WORKDIR /app

# 先只拷依赖清单，利用镜像层缓存
COPY musicdl-mobile/requirements.txt ./musicdl-mobile/requirements.txt
COPY musicdl/requirements.txt ./musicdl/requirements.txt
RUN pip install --upgrade pip \
 && pip install -r musicdl-mobile/requirements.txt -r musicdl/requirements.txt

COPY musicdl-mobile ./musicdl-mobile
COPY musicdl ./musicdl

RUN mkdir -p /app/musicdl-mobile/downloads \
 && useradd --create-home --uid 10001 appuser \
 && chown -R appuser:appuser /app
USER appuser

EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/api/health' % os.environ.get('PORT','8765'), timeout=4)"

WORKDIR /app/musicdl-mobile
CMD ["python", "app.py"]
