# Myelin — Agent Guidelines

See also [CLAUDE.md](CLAUDE.md) and [design/README.md](design/README.md) for architecture and visual tokens.

## Workspace & Tooling

- TypeScript monorepo using **npm workspaces** (`@myelin/core`, `@myelin/server`, `@myelin/web`, `@myelin/cli`). Use `npm`, never `pnpm`.
- Web app is **Solid 2.0** + Vite (`packages/web`). Note Solid 2.0 `<For>` behavior: unkeyed `<For each={...}>` passes a plain item, whereas `<For each={...} keyed={...}>` passes an accessor.
- Never commit `data/` or `.env`.
- **Orchestrator fallback:** When `delegate_task` fails for a requested provider/model (e.g. HTTP 400 / transport errors), invoke that provider's CLI directly (e.g. `codex exec -m <model> -c model_reasoning_effort="<effort>" ...`) rather than abandoning or silently switching models.

## Interface Principles

- **Self-evident affordances — no redundant `"Show"` / `"Hide"` labels**: Do not tack `"Show"`, `"Hide"`, `"Expand"`, or `"Collapse"` helper labels onto collapsible rows, cards, or sections. If a user wouldn't immediately know an element can expand or collapse, strengthen the affordance itself (chevron, surface/hairline, hover/press response, direct click-to-toggle on the section/card) rather than adding label clutter.
- **No trailing right-edge arrows (`→`)** on list items or clickable rows (e.g. branch rows, cards, navigation rows). Let hover fills, typography, and hairlines carry clickability.
- **No decorative colored status dots (`●`)** beside headings, labels, or list rows. Let typography, spacing, and quiet structural contrast carry state instead.
- **Use plain, self-evident labels** for user-facing metadata (e.g. `Easy` / `Medium` / `Hard`, not cryptic metaphors).
- **Use tokens only (`--v2-*`)** and support both light and dark themes cleanly without hard-coded colors.

## Engineering Principles

- **Affordance-first, not prompt-engineering**: When an LLM output fails a UX or structural expectation, fix the data schema, UI affordance, or server boundary first rather than piling extra rules into system prompts.
