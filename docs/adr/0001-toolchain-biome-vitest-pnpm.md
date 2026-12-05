# 0001. Toolchain: Biome for lint and format, Vitest for tests, pnpm 11

- Status: accepted
- Date: 2026-12-04
- Issue: #1

## Context

CLAUDE.md §4 leaves one choice open for M0: Biome, or ESLint + Prettier. We need lint and
format checks that run on every commit (`pnpm check`) and in CI, across about seven
TypeScript packages and a React dashboard.

## Decision

**Biome** (pinned to an exact version) does both lint and format.

- One binary and one config file (`biome.json`) replace ESLint, Prettier, their plugins and the
  config that keeps the two from fighting.
- It is fast enough to run on the whole repo before every commit without caching tricks.
- Its recommended rules cover the CLAUDE.md §8 quality bar: `noExplicitAny` (an exception
  needs a `biome-ignore` comment that gives a reason) and `noEmptyBlockStatements` (no silent
  `catch {}`), both set to `error`.
- Markdown is excluded, so prose in `docs/` and `CLAUDE.md` stays hand-formatted.

**Vitest** runs the tests. A single root `vitest.config.ts` lists each package as a project.

**pnpm 11.29.0** is pinned via `packageManager`. pnpm 12 ships a native binary that the
corepack bundled with Node 24.11 cannot load. Move to 12 once our minimum Node bundles a
corepack that supports it.

## Consequences

- Biome has no type-aware lint rules, so floating promises are not caught. If they become a
  problem, adding `typescript-eslint` for those rules alone is the escape hatch.
- Biome's React rules are fewer than eslint-plugin-react's. Revisit in M5 if the dashboard
  needs them.
- `complexity/useLiteralKeys` is off. It contradicts the tsconfig's
  `noPropertyAccessFromIndexSignature`, which requires `env["KEY"]` for index signatures so that
  "this key might be missing" stays visible. Biome can't see types, so it can't tell the cases apart.
- Contributors need the Biome editor extension for format-on-save. CONTRIBUTING says so.
