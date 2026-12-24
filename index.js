/**
 * Host half of the `dsh-swarm-it` bundle.
 *
 * SWARM IT is one persisted boolean per root Session, shared by that root's
 * whole subagent tree. It only contributes a model-facing prompt section while
 * enabled: this module registers no agent tool, appends no Session event, and
 * listens to no `system-prompt/assemble` hook.
 *
 * The Remote surface is declared with the same runtime markers the Typert
 * decorators generate, so the Gateway's source-mode fallback can export
 * `swarmIt/watch` and `swarmIt/setEnabled` without a decorator import.
 */

/** Services required before this plugin may mount. */
export const inject = ['subagents', 'systemPrompt', 'storageDomain'];

/** Stable property key read by `remoteMethods()` on a Service prototype. */
const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * Default model guidance. The live subagent concurrency limit is injected at
 * evaluation as `{{limit}}`; no fixed capacity is assumed anywhere here.
 */
const DEFAULT_GUIDANCE_TEMPLATE = `SWARM IT is enabled for this session. The host's current hard concurrency ceiling is {{limit}}; treat it only as an upper safety bound, never as a target. It can change during the session, so always respect the current value while choosing how many subagents to use.

Assess task difficulty, uncertainty, and separability before delegating. For simple, small, or strictly sequential work, act directly or use only a small number of subagents. For harder, larger, or more uncertain work, split it into only the independent, self-contained subtasks whose parallel execution is useful and verifiable, each with a clear goal, the context it needs, and a concrete expected deliverable; choose a number of subagents proportionate to those subtasks and the difficulty of the work.

When you use several subagents, issue their tool calls in the SAME assistant message so they start together instead of one at a time. While work remains, launch follow-up subagents only when a distinct independent task genuinely benefits. Do not spawn subagents to reach the current limit or keep concurrency slots occupied.

Choose subtasks with disjoint write scopes and avoid overlapping edits: assign each subagent clear ownership of the files or resources it may change. When the launched subagents finish, wait for their results, verify them against the requirements, and integrate them into one coherent outcome before giving your final answer.

Coordinate while the team works. Use list_agents to discover collaborators and direct send_message messages to share findings that change another teammate's next action; do not route every update through the Lead. Keep shared intermediate context in a clearly named shared workspace note file (prefer one writer or append-only entries) so any teammate can read it. When shared task-board tools are available, create or claim a task for each substantial subtask, record its write scopes and dependencies, and update it with concise results; otherwise use the shared note file and direct messages.

Do not delegate trivial, small, or strictly sequential work that you can complete directly. Reserve parallel delegation for work that genuinely benefits from splitting.`;

/**
 * Minimal structural record schema. The storage domain runtime calls
 * `parse(value)` when loading stored records; no zod package is available to
 * a dependency-free plugin, so this object supplies the same contract and
 * strips unknown fields on the way through.
 *
 * @param {unknown} value
 * @returns {{ enabled: boolean }}
 */
function parseSessionRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('dsh-swarm-it: stored session record must be an object with a boolean "enabled" field');
  }
  const enabled = value.enabled;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('dsh-swarm-it: stored session record must have a boolean "enabled" field');
  }
  return { enabled };
}

/** Schema shape expected by a storage-domain table declaration. */
const sessionRecordSchema = {
  parse: parseSessionRecord,
  safeParse(value) {
    try {
      return { success: true, data: parseSessionRecord(value) };
    } catch (error) {
      return { success: false, error };
    }
  },
};

/** One domain (`swarm_it`, version 1) with one root-Session-keyed table. */
const SWARM_IT_DOMAIN_SPEC = {
  name: 'swarm_it',
  version: 1,
  tables: {
    sessions: { valueSchema: sessionRecordSchema },
  },
};

/**
 * Validate the optional plugin configuration and select the guidance template.
 *
 * @param {unknown} config
 * @returns {string}
 */
function resolveGuidanceTemplate(config) {
  const provided = config === null || config === undefined ? undefined : config.guidanceTemplate;
  if (provided === undefined) return DEFAULT_GUIDANCE_TEMPLATE;
  if (typeof provided !== 'string' || provided.trim().length === 0 || !provided.includes('{{limit}}')) {
    throw new Error(
      'dsh-swarm-it: config.guidanceTemplate must be a non-empty string containing the {{limit}} placeholder',
    );
  }
  return provided;
}

/**
 * Mount the SWARM IT host feature.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ guidanceTemplate?: string }} [config]
 * @returns {Promise<void>}
 */
export async function apply(ctx, config = {}) {
  // Validate before touching storage so a bad config mounts nothing.
  const guidanceTemplate = resolveGuidanceTemplate(config);

  const domain = await ctx.storageDomain.open(SWARM_IT_DOMAIN_SPEC);

  // Register the domain disposer FIRST. Cordis disposes a fiber's effects in
  // reverse registration order, so storage is closed last, after the service
  // has marked itself closed and woken every watch stream.
  ctx.effect(() => () => domain.close(), 'swarm-it: domain close');

  const table = domain.table('sessions');

  /**
   * Per-root revision counters. A watcher captures the revision together with
   * its state read and waits for a different revision; this closes the
   * lost-wakeup window around both the initial yield and in-flight changes.
   * @type {Map<string, number>}
   */
  const revisions = new Map();

  /**
   * Waiting watchers grouped by root Session id. Each entry resolves its wait
   * promise exactly once, whether the wake came from a write, abort, or unload.
   * @type {Map<string, Set<() => void>>}
   */
  const waiters = new Map();

  /**
   * Per-root ordered write tails. Serializing writes makes the "no-op when
   * unchanged" check observe every earlier durable write and keeps `put`
   * ordering deterministic. A failed write never poisons later writes.
   * @type {Map<string, Promise<void>>}
   */
  const writeChains = new Map();

  /** Set by the service cleanup effect; no new writes or streams begin after. */
  let closed = false;

  const revisionOf = (rootId) => revisions.get(rootId) ?? 0;
  const readEnabled = (rootId) => table.get(rootId)?.enabled === true;

  /** Advance one root's revision and wake all of its current waiters. */
  function wake(rootId) {
    revisions.set(rootId, revisionOf(rootId) + 1);
    const set = waiters.get(rootId);
    if (set === undefined) return;
    waiters.delete(rootId);
    for (const notify of [...set]) notify();
  }

  /** Wake every waiter, used only when the service unloads. */
  function wakeAll() {
    for (const set of [...waiters.values()]) {
      for (const notify of [...set]) notify();
    }
    waiters.clear();
  }

  /**
   * Queue one task behind earlier writes to the same root.
   *
   * @template T
   * @param {string} rootId
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueueWrite(rootId, task) {
    const previous = writeChains.get(rootId) ?? Promise.resolve();
    const result = previous.then(task, task);
    // Stored tail never rejects, so one failed write cannot block the next.
    const tail = result.then(() => undefined, () => undefined);
    writeChains.set(rootId, tail);
    return result.finally(() => {
      if (writeChains.get(rootId) === tail) writeChains.delete(rootId);
    });
  }

  /**
   * Wait until `rootId` changes after `seenRevision`, the signal aborts, or
   * the service unloads. The state/revision check and waiter registration run
   * in one synchronous turn, so a change cannot slip between them.
   *
   * @param {string} rootId
   * @param {number} seenRevision
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<void>}
   */
  function waitForChange(rootId, seenRevision, signal) {
    return new Promise((resolve) => {
      if (closed || signal?.aborted === true || revisionOf(rootId) !== seenRevision) {
        resolve();
        return;
      }
      let set = waiters.get(rootId);
      if (set === undefined) {
        set = new Set();
        waiters.set(rootId, set);
      }
      let settled = false;
      const cleanup = () => {
        set.delete(notify);
        if (set.size === 0 && waiters.get(rootId) === set) waiters.delete(rootId);
        signal?.removeEventListener('abort', onAbort);
      };
      const notify = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        notify();
      };
      set.add(notify);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Shared root-state read used by the service and the prompt provider.
   * Throws when the root is unavailable or storage is closed; the prompt
   * provider catches and fails safe to an empty contribution.
   *
   * @param {import('@deepseek-ai/dsh-agent').Agent} agent
   * @returns {boolean}
   */
  function isEnabledFor(agent) {
    if (closed) return false;
    const root = ctx.subagents.rootOf(agent);
    return readEnabled(root.id);
  }

  // Ordinary methods with exact parameter names: the Gateway's source-mode
  // fallback parses the method source and maps `agent` through the registered
  // agent lookup and the trailing `signal` to cooperative cancellation.
  const servicePrototype = {
    async setEnabled(agent, enabled, signal) {
      if (typeof enabled !== 'boolean') {
        throw new TypeError('dsh-swarm-it: enabled must be a boolean');
      }
      if (closed) throw new Error('dsh-swarm-it: the SWARM IT service is closed');
      const root = ctx.subagents.rootOf(agent);
      if (agent !== root) {
        throw new Error(
          'dsh-swarm-it: only the root Session of a subagent tree may change SWARM IT; descendants share the root state',
        );
      }
      // Cancellation only prevents a write from starting. Once `table.put`
      // has been called this call waits for its durable outcome and does not
      // reject because the signal aborted afterwards.
      signal?.throwIfAborted();
      await enqueueWrite(root.id, async () => {
        signal?.throwIfAborted();
        if (closed) throw new Error('dsh-swarm-it: the SWARM IT service is closed');
        if (readEnabled(root.id) === enabled) return;
        await table.put(root.id, { enabled });
        wake(root.id);
      });
    },

    async *watch(agent, signal) {
      if (closed || signal?.aborted === true) return;
      const root = ctx.subagents.rootOf(agent);
      const rootId = root.id;
      // Capture revision and state in the same synchronous turn so a write
      // landing around the initial yield is replayed rather than lost.
      let seen = revisionOf(rootId);
      let current = readEnabled(rootId);
      yield { enabled: current };
      while (!closed && signal?.aborted !== true) {
        await waitForChange(rootId, seen, signal);
        if (closed || signal?.aborted === true) return;
        const revision = revisionOf(rootId);
        if (revision === seen) continue;
        seen = revision;
        const next = readEnabled(rootId);
        if (next === current) continue;
        current = next;
        yield { enabled: current };
      }
    },

    isEnabled(agent) {
      return isEnabledFor(agent);
    },
  };

  // Reproduce the decorator-generated v1 prototype descriptor: `setEnabled`
  // is a direct unary call and `watch` is a direct stream call. `isEnabled`
  // stays an in-process helper and is deliberately not exported.
  Object.defineProperty(servicePrototype, REMOTE_METHODS_KEY, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([
        Object.freeze({ method: 'setEnabled', invocation: Object.freeze({ kind: 'direct' }) }),
        Object.freeze({
          method: 'watch',
          mode: 'stream',
          invocation: Object.freeze({ kind: 'direct' }),
        }),
      ]),
    }),
  });

  const service = Object.create(servicePrototype);
  // Own property checked by the Gateway; `service` must be this exact object.
  service.typertRemote = Object.freeze({ service, serviceKey: 'swarmIt', namespace: 'swarmIt' });

  // Registered after the domain disposer so teardown runs this first:
  // closing the service wakes every waiting stream before storage is closed.
  ctx.effect(() => () => {
    closed = true;
    wakeAll();
  }, 'swarm-it: service shutdown');

  ctx.provide('swarmIt', service);

  /**
   * Evaluate the prompt contribution for one assembly. Fails safe to the
   * empty string when disabled, when there is no Agent, or when either live
   * read fails. The concurrency limit is read anew on every evaluation.
   */
  const promptText = (context) => {
    const agent = context?.agent;
    if (agent === undefined || closed) return '';
    try {
      if (!isEnabledFor(agent)) return '';
      const limit = ctx.subagents.capacityOf(agent)?.limit;
      if (typeof limit !== 'number' || !Number.isFinite(limit)) return '';
      return guidanceTemplate.split('{{limit}}').join(String(limit));
    } catch {
      return '';
    }
  };

  // The prompt is the only model-facing contribution. It has no retirement
  // text, and the provider itself returns '' while the switch is off, so a
  // disabled plugin contributes nothing.
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'swarm-it:policy',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
    interpolate: false,
    text: promptText,
  }), 'swarm-it: prompt');
}
