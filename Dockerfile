FROM node:22-bookworm-slim AS frontend
WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
COPY frontend/pose/package.json pose/
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
ARG WORKBENCH_BASE=/
RUN npm run build -- --base "$WORKBENCH_BASE"

FROM python:3.12-slim-bookworm AS runtime
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY requirements-pose.txt ./
# Use the CPU wheels on amd64 to avoid installing the CUDA runtime on the host.
ARG TARGETARCH
RUN if [ "$TARGETARCH" = amd64 ]; then \
        pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu \
          torch==2.6.0+cpu torchvision==0.21.0+cpu; \
    fi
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
