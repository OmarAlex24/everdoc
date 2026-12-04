# Architecture

The [API server](../apps/api/src/server.ts) listens on `PORT` and serves `GET /api/users`.
The desktop app talks to its main process over `app:open-file`.

## Deployment

Deployment is described in the [runbook](./runbook.md), which does not exist yet.
