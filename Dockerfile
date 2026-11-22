FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
RUN install --directory --owner=1000 --group=1000 --mode=0750 /data /status
COPY server.py ./
COPY public ./public
COPY seed ./seed
COPY imported-assets ./imported-assets
USER 1000:1000
EXPOSE 8080
CMD ["python", "server.py"]
