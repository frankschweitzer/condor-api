# condor-api

Backend API for Condor — caddie matching for private clubs. TypeScript + Express, deployed to GCP Cloud Run.

## Requirements

- Node 22 (see `.nvmrc`)
- Docker (for container builds)

## Getting started

```bash
npm install
cp .env.example .env   # optional; every var has a default
npm run dev            # http://localhost:8080/healthz
```

## Scripts

| Script           | What it does                                |
| ---------------- | ------------------------------------------- |
| `npm run dev`    | Run `src/server.ts` with reload (tsx watch) |
| `npm test`       | Vitest + Supertest                          |
| `npm run lint`   | ESLint, Prettier check, and `tsc --noEmit`  |
| `npm run build`  | Compile `src/` to `dist/`                   |
| `npm start`      | Run the compiled server                     |
| `npm run format` | Format everything with Prettier             |

## Configuration

Environment variables are parsed with Zod in `src/config/env.ts`. The process exits at startup if any are invalid.

| Var         | Default       | Notes                                   |
| ----------- | ------------- | --------------------------------------- |
| `NODE_ENV`  | `development` | `development` \| `test` \| `production` |
| `PORT`      | `8080`        | Cloud Run sets this                     |
| `LOG_LEVEL` | `info`        | `debug` \| `info` \| `warn` \| `error`  |

## Layout

```
src/
  app.ts          # Express app factory (used by server and tests)
  server.ts       # Entry point: env, listen, graceful shutdown
  config/         # Env parsing
  routes/         # HTTP routers
  services/       # Business logic
  middleware/     # Express middleware (errors, auth later)
  db/             # Drizzle schema + migrations (coming)
test/             # Vitest + Supertest
```

## Docker

```bash
docker build -t condor-api .
docker run --rm -p 8080:8080 condor-api
curl localhost:8080/healthz
```
