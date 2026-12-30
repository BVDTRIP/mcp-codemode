# Contributing

## Development Setup
```sh
npm ci
npm run build:worker
npm run typecheck
npm run audit:security
npm run test:bootstrap
```

## Pull Request Checklist
- `npm run typecheck` passes with zero errors.
- `npm run audit:security` passes with zero findings (no personal paths, no secrets, no `.env`/`.sqlite` tracked).
- All bootstrap and core tests pass without requiring Cloudflare credentials.
- Changes preserve idempotency and non-destructive config backups.
