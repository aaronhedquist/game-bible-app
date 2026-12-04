# Working on Game Bible

Guidance for anyone changing this codebase, people and AI coding agents alike. Read
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first for how the pieces fit together.

## Layout

- `app/`: React + TypeScript front end (Vite). `app/localBackend.ts` is the dev-server backend.
- `worker/`: Cloudflare Worker (sign-in, GitHub proxy, media, serves the app).
- `worker/scripts/setup.mjs`: `npm run setup`, which creates the GitHub App, Cloudflare Access, R2 and
  secrets, then deploys. It has no dependencies beyond Node and wrangler; it can be pointed at stand-in
  services with the `GB_*` environment variables listed at its top.
- `demo/`: config for hosting the demo build on Cloudflare.
- `docs/`: architecture notes and README screenshots.

This repo holds no bible content. Bibles live in a separate content repo (`REPO_OWNER`/`REPO_NAME` in
`worker/wrangler.toml`; `BIBLE_REPO` for local dev).

## Commands

```sh
cd app && npm install && cd ../worker && npm install   # once
cd app
npm run dev:demo                  # fastest way to try a change: sample bible, no setup, http://localhost:5173
BIBLE_REPO=../../my-bibles npm run dev   # against a real content repo on disk (commits with local git)
npm test                          # vitest
npx tsc -b --noEmit               # typecheck the app
npm run build                     # production build; must pass
npm run build:demo                # demo build into dist-demo/
cd ../worker && npx tsc --noEmit  # typecheck the Worker
```

Before you finish a change, run `npm test`, both typechecks and `npm run build`.

## Rules that are easy to break

- **Never change a node's file path.** Renames change `title`, moves change `parent`. History and
  conflict checks depend on stable paths.
- **New frontmatter keys go in both `NodeMeta` and `META_ORDER`** (`app/src/model.ts`), or they're
  silently dropped on save. Keep `serializeNode` output stable: a load followed by a save must not change
  a file.
- **Don't hard-code status or type keys.** Statuses and node types are user-defined per bible. Use
  `schema.ts` helpers: `isResolved`, `isParked`, `unresolvedKeys`, `defaultStatus`, `behaviorOf`,
  `hasPriority`.
- **Edits are drafts; one Save is one commit.** Don't write to the backend from a view. Go through
  the store (`updateNode`, `setStatus`, `createNode`, `moveNode`, `deleteNode`). The exceptions that
  commit immediately (comments, settings, members, new bible) re-read the file and retry on a conflict;
  follow that pattern.
- **Keep the three backends in step.** A change to the `Backend` interface needs `github.ts`, `local.ts`
  (plus a route in `app/localBackend.ts`) and `demo.ts`.
- **`useStore` selectors** may close over props; that's supported. Don't return a new object or array
  from a selector when the data hasn't changed if you can avoid it.
- **Rendered Markdown is untrusted.** Everything goes through DOMPurify in `Markdown.tsx`. Embeds are
  built from parsed ids or URLs, never by passing user HTML through.
- **Respect read-only mode.** Readers without GitHub see the app with `user.readOnly`. Every editing
  control must be hidden or disabled for them, and store writes throw.
- **No `alert`, `confirm` or `prompt`.** The demo runs in sandboxed frames that block them. Use
  `showError()` and in-page confirmations, like the two-click buttons in `SaveBar.tsx`.
- **The Worker is the security boundary.** The proxy only allows the configured repo, `/user` and
  read-only GraphQL. Keep it that narrow, and never let the client choose the repo.
- **No secrets in the repo.** Worker secrets are set with `wrangler secret put`, and personal values in
  `wrangler.toml` stay as placeholders.

## Style

- TypeScript strict, function components and hooks, no state library beyond `store.ts`.
- One stylesheet, `app/src/styles.css`, using the theme's CSS variables. Check dark and light.
- UI text is short, plain and sentence case. Errors say what happened and what to do next.
- Comments explain why, not what.

## Testing a UI change

`npm run dev:demo` gives a full bible with history, comments, a board and a conflict to look at. To
start it over, use **Start over** in the demo banner. Add or extend tests in `model.test.ts` or
`embeds.test.ts` for logic changes; they use a small fixture bible defined in the test file.
