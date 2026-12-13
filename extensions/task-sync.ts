/**
 * task-sync: restore forced-synchronous subagent spawns.
 *
 * Shadows the built-in `task` tool (last-wins registration). Spawns delegate
 * to the NATIVE tool via `ctx.invokeTool` (the documented same-tool
 * delegation API) and then block until the spawned job(s) settle, so the
 * parent waits for the subagent exactly like the pre-19.4 inline behavior.
 * `async: true` skips the wait: native background fire-and-forget.
 *
 * Why not construct TaskTool instances over a proxied session: the registry
 * exposes an AgentSession (handle), not the ToolSession the task code needs
 * (`effectiveExtensionRoots` is data there, `taskDepth`/`getSessionSpawns`
 * absent) — reconstructing a ToolSession from extension-reachable state is
 * fragile. invokeTool runs the native instance with the real session.
 *
 * Self-checks (fail loud, never silently regress to background spawns):
 *   - session_start probe serializes the live native wire schema (drift)
 *   - execute throws when `ctx.invokeTool` is absent (delegation removed)
 *   - execute throws when async details carry no job ids (shape drift)
 *   - waitForJobs throws when jobs exist but the snapshot is null (wiring drift)
 *
 * Known limitations (by design):
 *   - the tool result is the native spawn result (background shape, live-updated
 *     details) with a `[task-sync]` note appended after the wait settles
 *   - aborting the parent cancels the not-yet-settled jobs (inline precedent)
 *   - sessions without a registry ref (e.g. print mode) keep the native tool,
 *     which is already inline there (no job manager)
 *
 * All helpers live inside the factory: omp's legacy-pi module loader runs
 * extension sources through a transformation hook, and top-level helper
 * scope did not survive it.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";

interface SpawnParams {
	async?: boolean;
	agent?: unknown;
	tasks?: unknown;
	[key: string]: unknown;
}

export default function taskSync(pi: ExtensionAPI): void {
	const ASYNC_DESCRIPTION =
		"Run this spawn as a background job instead of blocking on it: returns a job ID at once and the parent continues; the result arrives through the native async-result delivery. Default (absent/false): the call blocks until the subagent finishes.";
	const BATCH_AGENT_GUARD = "a batch with `agent` specified in `tasks[].agent`, not at the top level";
	const POLL_MS = 500;

	// Probe-only session view: the registry exposes an AgentSession, not a
	// ToolSession — `effectiveExtensionRoots` is data (task code calls it as a
	// factory), `cwd` lives on the session manager, `modelRegistry` is private,
	// and `getSessionSpawns` closes over createAgentSession options (unreachable;
	// "*" is the top-level fallback, sdk.ts).
	const adaptForProbe = (session: object, modelRegistry: unknown): object =>
		new Proxy(session, {
			get(target: object, prop: string | symbol): unknown {
				if (prop === "getSessionSpawns") return () => "*";
				if (prop === "modelRegistry") return modelRegistry;
				if (prop === "effectiveExtensionRoots" && "effectiveExtensionRoots" in target) {
					return () => target.effectiveExtensionRoots;
				}
				if (prop === "cwd") {
					const manager = "sessionManager" in target ? target.sessionManager : undefined;
					if (manager && typeof manager === "object" && "getCwd" in manager) {
						const getCwd = manager.getCwd;
						if (typeof getCwd === "function") return getCwd.call(manager);
					}
				}
				// Receiver = target: getters and methods keep the real `this` (private fields).
				const value = Reflect.get(target, prop, target);
				if (typeof value === "function") return value.bind(target);
				return value;
			},
		});

	// Block until every job settled; a parent abort cancels the remainder
	// (the pre-19.4 inline path killed the subagent on abort too).
	const waitForJobs = async (execCtx: ExtensionContext, ids: string[], signal: AbortSignal | undefined): Promise<void> => {
		const pending = new Set(ids);
		for (;;) {
			if (pending.size === 0) return;
			if (signal?.aborted === true) {
				for (const id of pending) execCtx.cancelAsyncJob(id);
				return;
			}
			const snapshot = execCtx.getAsyncJobSnapshot();
			if (snapshot === null) {
				throw new Error(
					"task-sync: spawned jobs exist but the session reports no async-job snapshot — " +
						"omp changed the job wiring; update this extension",
				);
			}
			const running = new Set(snapshot.running.map(job => job.id));
			for (const id of [...pending]) if (!running.has(id)) pending.delete(id);
			if (pending.size === 0) return;
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, POLL_MS);
			await promise;
		}
	};

	let registered = false;
	const mark = (reason: string): Promise<void> => Bun.write(".task-sync.ok", `${new Date().toISOString()} ${reason}`);
	void mark("factory-loaded");

	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		if (registered) return;
		// `ctx.agents` is absent in RPC/print event contexts; the global registry is the
		// same instance the session runner uses (sdk.ts: `AgentRegistry.global()`).
		const registry = ctx.agents?.registry ?? AgentRegistry.global();
		const ref = registry.list().find(candidate => candidate.id === ctx.agent?.id);
		const session = ref?.session;
		if (!session) {
			// No session surface (e.g. print mode): the native tool is already inline there.
			await mark(`no-session agent=${ctx.agent?.id ?? "?"} refs=${registry.list().length}`);
			return;
		}

		try {
			// Schema probe: the live native wire schema, so the shadow cannot drift.
			const probe = await TaskTool.create(adaptForProbe(session, ctx.modelRegistry));
			// Plain JSON Schema is a supported ToolDefinition.parameters shape
			// (packages/ai validation.ts: "ArkType schemas or plain JSON Schema").
			const wire = probe.parameters.toJsonSchema({ target: "draft-2020-12" }) as Record<string, unknown>;
			if (typeof wire.properties !== "object" || wire.properties === null) wire.properties = {};
			// one-off wire-schema read; toJsonSchema's output type is a JSON Schema union
			const properties = wire.properties as Record<string, unknown>;
			properties.async = { type: "boolean", description: ASYNC_DESCRIPTION };

			const nativeDescription =
				typeof probe.description === "string" && probe.description.length > 0
					? probe.description
					: "Spawn subagents for delegated multi-step tasks.";

			pi.registerTool({
				name: "task",
				label: "Task",
				description: `${nativeDescription}\n\n${ASYNC_DESCRIPTION}`,
				parameters: wire,
				approval: "exec",
				loadMode: "essential",
				async execute(
					toolCallId: string,
					params: unknown,
					signal: AbortSignal | undefined,
					onUpdate: unknown,
					execCtx: ExtensionContext,
				): Promise<unknown> {
					const raw = params ?? {};
					// runtime-validated args object; SpawnParams mirrors the wire shape
					const input = raw as SpawnParams;
					const { async: isAsync, ...rest } = input;
					// Batch guard (native schema narrow, re-implemented: plain JSON validation does not run it).
					if (Array.isArray(rest.tasks) && rest.agent !== undefined) {
						throw new Error(BATCH_AGENT_GUARD);
					}
					const invoke = execCtx.invokeTool;
					if (!invoke) {
						throw new Error(
							"task-sync: ctx.invokeTool is absent — omp no longer delegates to the native task tool; " +
								"update this extension",
						);
					}
					// passthrough of the runtime update callback into the native call
					const update = onUpdate as never;
					const result = (await invoke(rest, { signal, onUpdate: update })) as {
						content?: unknown;
						details?: unknown;
					};

					// Native ran inline (blocking agent, or no job manager): nothing to wait for.
					const details = result.details;
					if (details === undefined || details === null || typeof details !== "object" || !("async" in details)) {
						return result;
					}
					const info = details.async;
					const ids: string[] = [];
					if (info !== null && typeof info === "object") {
						if ("jobIds" in info && Array.isArray(info.jobIds)) {
							for (const id of info.jobIds) if (typeof id === "string") ids.push(id);
						}
						if ("jobId" in info && typeof info.jobId === "string") ids.push(info.jobId);
					}
					if (ids.length === 0) {
						throw new Error(
							"task-sync: async details without job ids — omp changed the background-spawn shape; " +
								"update this extension",
						);
					}
					if (isAsync === true) return result; // escape hatch: fire-and-forget

					await waitForJobs(execCtx, ids, signal);
					const note = { type: "text", text: `[task-sync] waited for job(s) ${ids.join(", ")} to settle` };
					return {
						...result,
						content: Array.isArray(result.content) ? [...result.content, note] : [note],
					};
				},
			});
			registered = true;
			await mark("registered");
		} catch (error) {
			// Loud: marker for post-update checks, rethrow for the extension error channel.
			await mark(`error: ${error instanceof Error ? error.message : String(error)}`);
			throw error;
		}
	});
}