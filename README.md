# omp-sync-tools

omp extensions for subagent spawn control.

## task-sync

Restores forced-synchronous subagent spawns (omp ≥ 19.4.10 backgrounds every
non-`blocking` spawn unconditionally; the `async.enabled` setting is gone).

Shadows the built-in `task` tool: spawns delegate to the native tool via
`ctx.invokeTool`, then the call blocks until the spawned job(s) settle — the
parent waits for the subagent like the pre-19.4 inline behavior. Pass
`async: true` for the native background fire-and-forget path.

### Install

Preferred — plugin link (symlinked into the plugin set, watched for changes;
the repo root `package.json` carries the manifest):

```sh
omp install /path/to/omp-sync-tools   # local dir → `omp plugin link`
omp plugin list                       # verify; remove: `omp plugin remove omp-sync-tools`
```

Alternative — plain copy of `extensions/task-sync.ts` into the project's
`.omp/extensions/` or `~/.omp/extensions/`. No dependencies beyond omp itself.

### Verify

After a session starts, `.task-sync.ok` in the project directory says
`registered` (shadow active), `no-session ...` (native tool kept — print mode
is already inline there), or `error: ...` (probe failed; native background
behavior remains — check omp's extension error output). The tool schema gains
an `async` boolean when the shadow is active.

### Behavior notes

- Approval UX is unchanged: the native task tool is `approval: "exec"`; the
  shadow declares the same tier.
- Aborting the parent cancels not-yet-settled jobs (the pre-19.4 inline path
  killed the subagent on abort too).
- The shadow schema is extracted live from the native tool at session start,
  so it tracks omp's task parameters; the session-start probe fails loudly on
  drift instead of silently falling back.
- Update obligation: after an omp update, a stale extension fails loud
  (marker `error: ...` or tool-call errors), never silently regressing to
  background spawns. Re-copy the file after updates.

### Known limitations

- Subagents run as native jobs, so they keep full native behavior (their own
  job manager, background jobs inside them); only the parent's wait is added.
  The tool result stays in the native background shape (live-updated
  `details`) with a `[task-sync]` note appended after the wait.
- Subagent sessions whose spawn policy differs from the top-level default
  (`options.spawns`) render the description with the `"*"` fallback policy.
- Sessions without a registry ref keep the native tool (print mode: already
  inline — no job manager there).

### Verified (omp 19.6.0, RPC mode)

- Shadow registers; schema enforces native params + `async`.
- End-to-end spawn: parent blocks ~9 s while the subagent runs, returns
  `isError: false`, and the parent answers with the subagent's exact output
  in the same turn.
- Extension loads under omp's legacy-pi module loader (helpers inlined in the
  factory; top-level helper scope does not survive the loader transform).
- `omp install <repo>` (plugin link) loads and registers from a clean
  directory with no `.omp/extensions/` present.

Not verified here: TUI mode (no PTY in the build sandbox) and `async: true`
spawn timing (code path is the native result returned unwaited).