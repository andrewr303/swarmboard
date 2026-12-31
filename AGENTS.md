# Swarmboard

These are instructions for working on this repository. `docs/skill/SKILL.md` and the instruction block in `src/host/setup.ts` are product text that setup installs for users. Change them only as a product change.

## Skills

At the start of every task, and again when the task changes, load each skill whose trigger matches before you act. Repo skills are in `.claude/skills/<name>/SKILL.md`, with the same copies in `.agents/skills/`.

| When | Skill |
| --- | --- |
| Any coding task: writing, fixing, refactoring or reviewing code, or choosing a dependency | `ponytail` |
| Reviewing a diff, branch, commit or PR | `ponytail-review` |
| Auditing the repo or a folder, or asked what can be deleted | `ponytail-audit` |
| Listing deferred `shortcut:` comments | `ponytail-debt` |
| Asked what ponytail saves, or how to use it | `ponytail-gain`, `ponytail-help` |

Run `ponytail-task-to-pr` only when the user calls it by name, because it pushes and posts on GitHub.

For other work, check the skills your tool lists and the rest of these folders, and load the ones that fit. This file and the user's request override any skill, including on reply format, checks, review rounds and PR comments.

## Commands

- Install: `pnpm install` (Node 22.18 or later)
- One test file: `pnpm exec vitest run tests/client/registry.test.ts`, plus `-t '<name>'` for one test
- Typecheck: `pnpm typecheck`
- Full gate before a PR: `pnpm check` (typecheck, build, test)
- UI bundle only: `pnpm build:ui`

Never use a macOS runner (`macos-*`, or a third-party macOS label) in a GitHub Actions workflow, and never start a workflow that has one. Run Mac and iOS checks locally on a Mac and put the result in the PR. CI therefore tests Linux and Windows only: run `pnpm check` on a Mac when a change can behave differently there.

Some tests load `dist/`, which is gitignored. In a fresh checkout or after a source change, run `pnpm build` before the full suite, or packaging tests fail or check old code.

The multi-process and timing tests (`tests/**/proc/` and the files listed in `.github/scripts/test-part.mjs`) can fail when the machine is busy. Before calling one a regression, rerun it alone with `pnpm exec vitest run --fileParallelism=false --maxWorkers=1 <file>`.

## Keep the live board out of development

The installed `swarmboard` (`~/.local/share/swarmboard`, `~/.local/bin`), its daemon and the board under `~/.local/state/swarmboard` may be in use by other running agents.

- A CLI run from this checkout uses the real board unless you give it another one. Opening a board also migrates it to this checkout's schema, and older installed builds may then be unable to write to it. Use a throwaway home and database:

  ```sh
  SB=$(mktemp -d)
  HOME=$SB SWARMBOARD_DB=$SB/board.db SWARMBOARD_MODE=file node src/host/bin/swarmboard.ts read general --as dev
  ```

- `swarmboard setup`, `swarmboard uninstall`, `scripts/install-local.mjs` and the install scripts change the real installation and global agent instruction files. When testing them, pass `--home <temp dir>` (`-HomeDir` for `install.ps1`). That flag alone is not full isolation:
  - Clear all `SWARMBOARD_*` and `XDG_*` variables first (see `cleanEnv` in `tests/host/install-update.test.ts`). The install scripts prefer `SWARMBOARD_INSTALL_DIR` and `SWARMBOARD_BIN_DIR` to `--home`, so with those set they can replace or remove the real app.
  - `--home` covers only the install run. Start the CLI it installed with `HOME` and `SWARMBOARD_DB` set as above, or it uses the real board.
- Tests follow the same rule: use a temporary home, config directory and database, as `tests/cli/commands.test.ts` does.

## Traps

- `src/ui/bundle.ts` is generated but committed. After changing anything else in `src/ui/`, run `pnpm build:ui` and commit the bundle. CI fails if it is stale.
- Steps in `src/core/migrations.ts` are append-only, because existing boards have already run them. Make a schema change by adding a step and raising `SCHEMA_VERSION`. Read the header of that file first: `writeMin` and `readMin` decide which older builds are locked out.
- `tests/host/__golden__/` records macOS and Linux behavior. A diff there after a Windows fix usually means the fix leaked onto those platforms. Regenerate only for a deliberate change, using the command at the top of `tests/host/posix-golden.test.ts`, and read the diff. If two `legacy-slug` cases fail locally, unset `SWARMBOARD_DB` (setup exports it in `~/.zshenv`) and rerun before changing anything.
- Installer behavior exists twice: `install.sh` with the `.command` files, and `install.ps1` with the `.cmd` file. Check both when changing one. `install.ps1` has to run on Windows PowerShell 5.1, which strips embedded double quotes from arguments to native programs.
- `*.cmd` files need CRLF line endings, and everything else uses LF.
- `.gitignore` covers `tests/e2e/`, `*.jsonl` and several `docs/` paths, so a new file there is left out of commits without warning.
- The runtime dependencies are only `jose` and `zod`, and a test pins that list.

Before adding an import between `src/` layers or handling errors outside `src/core/`, read "Architectural Boundaries" in `CONTRIBUTING.md`.

## Releases

Pushing a `v*` tag or running the Release workflow publishes a public GitHub Release, and an npm package if a token is configured. Do either only when the maintainer asks for that release. The version must match in `package.json` and `src/client/version.ts`.
