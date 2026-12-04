# Contributing to Yardmaster

Thanks for helping. This project has a strict workflow so that `git log` stays a readable
record of real engineering. [CLAUDE.md](CLAUDE.md) is the full rulebook (AI assistants read it at
the start of every session). This page is the short version for humans.

## Setup

```sh
corepack enable pnpm        # pnpm 11, pinned in package.json
pnpm install
pnpm check                  # lint + typecheck + test
```

Node 24.11+ is required; 26 (current LTS) is recommended. Install the
[Biome editor extension](https://biomejs.dev/guides/editors/first-party-extensions/) for
format-on-save. `pnpm format` fixes formatting from the command line.

## Workflow

1. **Every change starts from an issue.** Comment on it before starting so work isn't duplicated.
2. **Branch** as `<type>/<issue-number>-<short-slug>`, e.g. `feat/14-docker-runner`.
3. **Commit at logical checkpoints.** One commit = one coherent change that passes `pnpm check`,
   roughly 20–250 lines, tests in the same commit or the next one. Fold formatting and typo
   fixes into the commit that introduced them (`git commit --fixup`, then
   `git rebase -i --autosquash`) before your first push. Don't rewrite history after review.
4. **Open a PR** using the template. Aim for 3–8 commits and under ~400 changed lines; if it
   grows past that, split the issue.
5. CI must pass. Every review comment gets a fix (new commit) or a reply explaining why not.
6. Maintainers merge with **rebase merge**, so each commit lands on `main` as written.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/):
`type(scope): imperative summary` (≤ 72 chars), a blank line, a body explaining **why**, then
`Refs #<issue>`. Types: `feat fix refactor test docs build ci chore perf`. The scope is the
package name (`core`, `adapters`, `runtime`, …).

```
feat(core): add guarded task state machine

Transitions are a lookup table so illegal moves fail loudly instead of
silently corrupting task state.

Refs #9
```

Not accepted: `update`, `fix bug`, `wip`, empty or backdated commits, or commits that break the
build.

## Code rules

- TypeScript strict. No `any` without a `biome-ignore` comment explaining why. No silent
  `catch {}`.
- Public functions get a one-line doc comment. Non-obvious decisions get an ADR in `docs/adr/`.
- Error messages say what failed and what to do next.
- **Provider compliance is not negotiable** (CLAUDE.md §2): never read or forward any CLI's
  credentials, drive each provider only through its official CLI, and verify CLI flags with
  `--help` instead of guessing.

## AI-assisted contributions

Welcome, and this project is built that way itself. You are responsible for every line you
submit: run it, test it, and keep the assistant's `Co-Authored-By` trailer.

## Conduct

This project follows the [Contributor Covenant 3.0](CODE_OF_CONDUCT.md).
