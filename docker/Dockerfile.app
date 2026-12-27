# The API and the run worker (one image, two commands; docker-compose.prod.yml). Playwright's image brings the browsers.
FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/data/package.json packages/data/
COPY packages/ai/package.json packages/ai/
COPY packages/runner/package.json packages/runner/
COPY packages/reports/package.json packages/reports/
COPY packages/pipeline/package.json packages/pipeline/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
COPY demo-app/package.json demo-app/
RUN npm ci --include-workspace-root --workspace=@qa/core --workspace=@qa/data --workspace=@qa/ai --workspace=@qa/runner --workspace=@qa/reports --workspace=@qa/pipeline --workspace=@qa/api --workspace=@qa/worker --ignore-scripts && npm cache clean --force
# Everything the app writes is under /data (a volume), which belongs to the unprivileged user; the code does not.
RUN mkdir -p /data && chown pwuser:pwuser /data
COPY packages packages
COPY playbooks playbooks
COPY apps/api apps/api
COPY apps/worker apps/worker
ARG VERSION=dev
ENV NODE_ENV=production HOME=/tmp QA_VERSION=$VERSION \
    QA_WEB_RUNS_DIR=/data/runs-web QA_WEB_UPLOADS_DIR=/data/uploads-web QA_DATA_DIR=/data/store QA_RUNS_DIR=/data/runs QA_WORKSPACES=/data/workspaces
USER pwuser
CMD ["node", "--import", "tsx", "apps/api/src/main.ts", "--port", "8080"]
