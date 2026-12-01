# Swarmroom web

The SvelteKit client uses Fastify for sign-in, workspace and channel management, and live chat. Workspace and message data are stored by the control plane in PostgreSQL.

## Development

Follow the local development guide to build the shared packages, apply PostgreSQL migrations, configure GitHub sign-in, and start Fastify and the client. [Local development](../../docs/INFRASTRUCTURE.md#local-development)

Vite proxies `/api`, `/auth`, `/ws`, and `/collaboration` to Fastify. The browser uses its HttpOnly cookie to authenticate the WebSocket.

## Build

Run `pnpm build`. Serve `apps/web/dist` and route `/api`, `/auth`, `/ws`, and `/collaboration` to Fastify under the same public origin. Configure `GITHUB_CALLBACK_URL` with that public origin and enable WebSocket upgrades for `/ws` and `/collaboration`.

## Browser integration tests

Build the workspace and install Chromium. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database whose name ends in `_test`, and keep ports 3000 and 5173 free.

```sh
pnpm build
pnpm --filter @swarmroom/web exec playwright install chromium
pnpm --filter @swarmroom/web test:e2e
```

The suite applies migrations, starts Fastify and Vite, and seeds short-lived test sessions directly in PostgreSQL.
