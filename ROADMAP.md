# wingman: roadmap

Concepts and decisions are in `DESIGN.md`; the original v0.1 build plan is kept in `docs/history/PLAN.md`. Two principles hold for every phase: tools take an `account` parameter and no code mentions "A" or "B" (so going from 2 to N accounts needs no rewrite), and everything specific to Claude Code (command line, environment variable, event format, system prompt injection) stays behind the runner interface so other providers plug in as adapters.

The order follows dependencies: first make the public project healthy, safe and portable, then manage accounts, then act on account state, add providers (Codex, OpenCode) once account state is known, and only then choose targets by policy, continue runs and cap load across all providers.

## Done

**v0.1** (released as 0.1.x): MCP server `wingman` with `wingman_start`, `wingman_status`, `wingman_result` (paged), `wingman_cancel`, `wingman_list`, `wingman_cleanup`; detached one-shot runs with state on disk; environment allowlist; a worktree per run cut from the caller's HEAD, with lock and cleanup; `readonly` and `edit` presets; guardrails (prompt, `WINGMAN_STATUS`, no push, no plugin management, no recursion, ref, config and hooks snapshot); masked output; `rate_limit_event` recorded per run; `wingman-wait`; skill `new-agent`; `another-login.sh` (login, launcher, registry entry); CI and a quality gate.

**v0.2** (0.2.0): the prompt goes to the agent over stdin (not visible in `ps`); preset `edit-files` (no `node`, `npm`, `Agent`, `Skill`); `proc.ts` platform layer (`/proc` on Linux, `ps` on macOS) with a macOS CI job; `wingman wait` and `wingman gc` in the bundle (old run directories, stale locks, orphan worktrees). The macOS path has had little real-world use.

**v0.3** (0.3.0): `wingman accounts` (list, add, disable, enable, remove), the read-only tool `wingman_accounts`, `wingman doctor` (offline and `--online`), the `add-account` skill. Mutations stay in the CLI on purpose.

**v0.4** (0.4.0): a run that ends `rate_limited` writes `status: rate_limited` and `limited_until` to its account; the limit expires on read (no job); selection skips limited accounts and an explicit limited account is refused naming `limited_until`; `wingman accounts mark-limited --until` and `clear-limited`; the `rate_limited` answer and a refused start name the other active accounts; `accounts list` and `wingman_accounts` report limited state and run counts per outcome; `wingman doctor` lists limited accounts as warnings.

**v0.4.1** (0.4.1): denied commands are reported (`permission_denials`, plus a `hint` naming up to five denied heads); prompt rule 5 forbids `cd`, `git -C` and `npx`; every tool rejects unknown parameters; `wingman_result` adds `pages_left` and a `next` line; `wingman_cleanup accept` returns the run branch and a capped `diff_stat`; default `max_turns` per preset.

**v0.5.5**: weighted account selection (`weight`, `wingman accounts set-weight`; share shown in `accounts list`).

**v0.5.10**: the caller decides on a worktree; a `readonly` run runs in `cwd` by default, `worktree:true` opts in.

**v0.5.12**: usage-review fixes: 429 and quota errors end `rate_limited` and limit the account, `failure_reason` in `meta.json`, shell reads in the edit presets, a hint per denied command, the Edit and Write rule in the guard prompt, `cleanup_pending` and `wingman gc --branches`.

**v0.5.6**: failure circuit breaker: 3 failed runs in a row limit an account for 30 minutes (`limited_reason: consecutive_failures`).

**v0.5** (0.5.0 to 0.5.4): providers other than Claude Code. The adapter registry picks the adapter from the account's `provider`; accounts can set a model per tier (`--haiku`, `--sonnet`, `--opus`); Codex (`codex exec`, sandbox by preset, wingman commits for it) and OpenCode (`opencode run`, per-run permission config, XDG-isolated profile) run behind the same `wingman_*` tools and masked, paged report. Guardrails are weaker than for Claude (prompt-level plus the sandbox or permission config); see the README.

**v0.1.x** (patch releases): CI actions pinned by SHA and Dependabot; code of conduct, issue and PR templates, release checklist (`docs/RELEASING.md`); timing-dependent tests replaced by polling; retention and deletion of `~/.wingman` documented.

## Planned

| Phase | Goal | Scope | Done when | Depends on |
|---|---|---|---|---|
| **v0.6 Selection policy** | Pick targets by policy instead of at random. | `tags`, `priority`, `scope`, filters; least-recently-used default; skill `pick-account`; failover stays the caller's decision | With three accounts, selection honors tags and priority and skips limited ones, in tests | v0.4, v0.5 |
| **v0.7 Follow-ups and limits** | Continue work and avoid overloading an account. | Follow-up run on the same account (`--resume` with the recorded session id); per-account concurrency cap and an optional queue; optional sandbox wrapper (`bubblewrap`, `sandbox-exec`) for `edit`; `setup` restricted or opt-in | A follow-up run keeps the earlier context; N runs over M accounts never exceed the cap in a stress test; a documented attack test (`env git push`, `node -e`) is blocked under the sandbox | v0.2, v0.4, v0.5 |

## Verification debt

Not verified yet, each owned by the phase that depends on it: spawning from a real interactive Claude Code session (open since v0.1), whether `--bg` background sessions work under a custom `CLAUDE_CONFIG_DIR` (v0.7), `acceptEdits` versus `auto` permission mode for `edit` (open since v0.3), whether the settings symlink survives a Claude Code rewrite (v0.3 `doctor`), and a Claude Code version compatibility matrix with a canary CI job (open since v0.3).

## Out of scope for now

Automatic failover without the caller's decision, a pre-run quota gauge, resuming a run on a different account.
