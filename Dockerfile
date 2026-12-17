FROM node:22-bookworm-slim AS frontend
WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
COPY frontend/pose/package.json pose/
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim-bookworm AS runtime
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY requirements-pose.txt ./
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir -r requirements-pose.txt

FROM runtime
COPY core/ core/
COPY backend/ backend/
COPY scripts/ scripts/
COPY --from=frontend /frontend/dist frontend/dist/
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "backend.smart_app.main:app", "--host", "0.0.0.0", "--port", "8000"]
