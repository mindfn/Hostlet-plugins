---
name: hostlet-plugin-author
description: Use when asked to create, extend or fix a Hostlet external plugin (plugin.yaml, start(ctx), entry.op operations, PDL console views, bundled skills) in a hostlet-plugins checkout.
---

# Writing a Hostlet plugin

You are building an external plugin for Hostlet, a local multi-agent host. Follow the host's contract exactly; do not invent APIs. When something here is not enough, read the Hostlet source next to this repository (`../hostlet/src/sdk/`, `../hostlet/src/core/plugins/plugin-manifest.ts`) or an existing plugin in this repository that does something similar.

## Before writing code

1. Read `docs/plugin-development.md` in this repository. It is the contract.
2. Check the layout: this repository and the `hostlet` source checkout must share a parent directory, and `../hostlet` must have run `npm ci && npm run build`. If not, tell the user what to run instead of working around it.
3. Settle with the user, in one short exchange if it is unclear: what the plugin does, which actions members (AI agents) may take on their own, which need the owner's approval, and what the owner sees in the console.

## Steps

1. Scaffold from the template, never from scratch:
   `node scripts/new-plugin.mjs <plugin-id> "<display name>"`
2. Edit `plugin.yaml`: name, description (zh and en), `configuration` fields. Secrets use `kind: secret` with no default.
3. Put business logic in `src/`. Keep `index.ts` to wiring: `needs`, `entry.group`, `entry.op`, hooks.
4. One `entry.op` per thing the plugin can be asked to do:
   - name `<group>.<action>`, group = plugin ID with non `[a-z0-9_]` characters replaced by `_`;
   - `topic: 'topicId'` when it acts on the caller's topic;
   - `agent: true` for safe member actions, `agent: 'approve'` (plus `approval()`) for destructive, costly or outward-facing ones, omit `agent` for owner-only ones;
   - validate input and throw `ArgsError` / `HttpError` with a short message.
5. Store data under `home.path('data', ext.id, ...)`, never in `ext.dir`. Read settings at use time; if a setting is only read at start, reload on `config.changed` for `plugin:<id>`.
6. Console: declare views in `console/pdl.json`, data reads in `requests`, logic in `console/view.mjs` (`models`, `actions`). Give each request `pushed: "<id>.<view>"` and back it with `push.scoped('<id>.<view>', { list: (scope) => [view] })`: the read operation returns `(await scoped.read(queryScope(args)))[0]`, and every write calls `scoped.sync()`. Keep `list` free of side effects. Use `invalidateOn` (re-read the whole view on an event) only when the view cannot be pushed per query. The template's notes view shows the full pattern.
7. Update `skills/<id>-notes/` (rename it) so members learn when and how to call the operations.
8. Extend `tests/plugin.test.ts`: install into `testHost()`, call every operation as the owner and as a member, check permission levels and the console fragment.

## Before handing back

- `npm run typecheck` and `npm test` in the plugin directory both pass.
- Only erasable TypeScript (no `enum`, parameter properties or `namespace`).
- No personal paths, tokens, account names or chat content in code, fixtures or docs.
- Runtime npm dependencies are bundled or installed in the package; `hostlet/sdk` is provided by the host.
- The plugin README says what it does, its prerequisites, its settings and how to install it.
- Tell the user how to install it: Hostlet console → Plugins → Install from directory → choose the plugin folder. After later edits, update the plugin from its page to hot-reload it.

Do not change the Hostlet core to make a plugin work. If the plugin needs a capability the host does not offer, stop and describe the missing general capability to the user.
