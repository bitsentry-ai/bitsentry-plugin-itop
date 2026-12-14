# iTop plugin

`@bitsentry/plugin-itop` runs CRUD and lifecycle actions on iTop tickets, requests and CMDB objects over the REST/JSON API. Its action ids, field keys and result fields are a contract with hosts and saved runbooks: add, never rename.

## Hard stops

- Never run the debug CLI or any action against a real iTop unless asked, and never pass `--confirm-write` on your own.
- Never commit an auth file or put credentials on the command line (use `BITSENTRY_PLUGIN_AUTH_FILE`). Never log tokens, passwords or ticket contents.
- Update, delete and `apply_stimulus` target one numeric `id`, never OQL or bulk keys. Delete previews by default; real deletion needs `simulate: false` and `confirmDelete: true`. Status changes go through `apply_stimulus`. After a write times out, reconcile before retrying.
- Writing `fields.public_log` can notify the customer. Treat it as sending a message.
- Requests go only to an exact HTTPS base in `ITOP_ALLOWED_BASE_URLS`, with redirects refused. Do not hard-code classes or fields beyond the `UserRequest` default and the parent classes TeemIP's own commands accept; data models differ per install.

## Verify

CI runs plain `pnpm`. When checked out inside Desktop CE, add `--ignore-workspace` after `pnpm`.

```sh
pnpm install --frozen-lockfile && pnpm run format && pnpm run typecheck && pnpm run lint && pnpm run knip && pnpm test && pnpm run build
```

`build` fails when a `create_`, `update_`, `delete_` or `apply_` action is not `write`, or when `package.json` and `src/plugin.ts` versions differ.

## PRs

- Never push to `main`. Branch from the latest `origin/main` and open a draft PR only when asked. Body: `## Problem`, `## Change`, `## Verification`.
- No `Co-Authored-By` lines or AI attribution. Do not request reviewers or assign anyone.
