# apps/api

REST + WebSocket API (Express 5, drizzle, Postgres). The OpenAPI source is `src/openapi/spec.ts`; `npm run api:generate` renders `openapi.yaml` and the typed clients. WebSocket hub: `src/ws/hub.ts` (`/v1/ws`).
API definition: [openapi.yaml](openapi.yaml).
