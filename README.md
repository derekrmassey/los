# Line of Sight Service

A Node.js HTTP service that evaluates whether the line of sight between an observer and a target is clear or blocked, using terrain elevation data from [opentopodata.org](https://api.opentopodata.org).

---

## Docker Image Requirements

### Base Image

Use an official Node.js image. The service has **no native dependencies**, so a slim variant is sufficient:

```
node:22-slim
```

Minimum supported Node.js version: **18** (requires built-in `fetch` and ES module support).

### Exposed Port

The service listens on port **3000** by default. Override with the `PORT` environment variable.

```dockerfile
EXPOSE 3000
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Port the HTTP server listens on |

### Filesystem

No persistent storage or mounted volumes are required. The service uses an in-process memory cache for elevation responses.

### Network Access

The container must have **outbound internet access** to reach the elevation API:

```
https://api.opentopodata.org
```

No inbound ports other than `PORT` are required.

### Start Command

```dockerfile
CMD ["node", "los-service.mjs"]
```

---

## Minimal Dockerfile Example

```dockerfile
FROM node:22-slim

WORKDIR /app

COPY package.json .
COPY los-service.mjs .

EXPOSE 3000

CMD ["node", "los-service.mjs"]
```

No `npm install` step is needed — the service uses only Node.js built-in modules.

---

## Health Check

```dockerfile
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"
```

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check — returns `{"ok": true}` |
| `POST` | `/api/line-of-sight` | Evaluate line of sight between two points |
| `GET` | `/docs` | Swagger UI |
| `GET` | `/openapi.json` | OpenAPI 3.0 spec |
# los
