# Spend Gate Lab

- Use the project-local `cf` CLI (`npm run dev`, `npm run build`, `npm run deploy`). `cloudflare.config.ts` is the source of binding and Durable Object declarations.
- Run `npm run check` before handoff; it generates binding types and tests the real Worker and SQLite Durable Object in workerd.
- The public build uses simulated charges. The `gateway` mode is a separate, credentialed Worker. Keep credentials, account bearer tokens, and prompts out of source, snapshots, and logs.
- Keep the README's independent-demo and AS IS notices. Deploy to an explicitly selected account; do not push repository changes as part of deployment.
