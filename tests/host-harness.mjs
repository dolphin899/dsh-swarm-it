#!/usr/bin/env node
/**
 * host-harness.mjs — self-contained fake-Cordis-context harness for the
 * SWARM IT Host plugin (`../index.js`).
 *
 * This is a TEST HARNESS, not a bundle file. It imports the plugin with a
 * file URL (no DSH packages, no loader), calls the exported `apply(ctx, config)`
 * directly, and checks the documented Host behavior. The fake context only
 * implements the structural contracts the plugin uses:
 *
 *   ctx.effect(fn, label)               immediate effect + reverse disposal
 *   ctx.provide(name, value)            in-memory service registration
 *   ctx.storageDomain.open(spec)        in-memory, schema-validating domain
 *   ctx.subagents.rootOf / capacityOf   mutable fake agent tree/capacity
 *   ctx.systemPrompt.getSectionOrder    TEAM_POLICY -> 600
 *   ctx.systemPrompt.section(def)       section registry + direct text eval
 *
 * Persistence is simulated by passing the SAME `store` Map to a fresh fake
 * context (a resume/unload+reload). No session service exists: the fake has
 * no `session`/`sessions`/`tools`, and `ctx.on` throws if called, so accidental
 * integration with those APIs fails loudly. The harness validates stored
 * records with the plugin's `valueSchema.parse` in both `put` and `open`
 * (the real domain checks at the durable read boundary; validating put too
 * is an intentional harness strictness that exercises the hand-written
 * schema).
 *
 * Run with plain Node:
 *   node .\host-harness.mjs
 *
 * Exit code 0 = all cases PASS. On any failure, stack + case details are
 * printed and the exit code is 1. A child-process probe (same file with
 * `--cleanup-exit-probe`) verifies disposal leaves no referenced timer/handle
 * preventing natural Node exit.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF_PATH = fileURLToPath(import.meta.url);
const PLUGIN_PATH = path.resolve(HERE, '..', 'index.js');
const PLUGIN_URL = pathToFileURL(PLUGIN_PATH).href;

const MARKER_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';
const SERVICE_NAME = 'swarmIt';
const TABLE_NAME = 'sessions';
const INJECT_EXPECTED = ['subagents', 'systemPrompt', 'storageDomain'];
const RESERVED_SECTION_NAMES = new Set([
  'harness:identity',
  'deployment:persona-prefix',
  'deployment:persona-suffix',
]);
const TEAM_POLICY_ORDER = 600;

const TEST_TIMEOUT_MS = 2500;
const CASE_TIMEOUT_MS = 30000;
const PROBE_TIMEOUT_MS = 15000;
const PROBE_FLAG = '--cleanup-exit-probe';
const PROBE_MARKER = 'SWARM_IT_EXIT_PROBE_OK';
const IS_PROBE = process.argv.includes(PROBE_FLAG);

/** Unhandled rejections are collected so they can fail the case that caused them. */
const processErrors = [];
if (!IS_PROBE) {
  process.on('unhandledRejection', (reason) => {
    processErrors.push({ type: 'unhandledRejection', reason });
  });
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/** One macrotask turn. Used to let async generators install their waiters. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Flush both microtasks and the pending unhandled-rejection check. */
async function flushAsync() {
  await tick();
  await tick();
}

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

async function withTimeout(value, ms, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(value),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`TIMEOUT after ${ms}ms: ${label}`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function errorText(error) {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function lineText(source, lineNumber) {
  const lines = source.split(/\r?\n/);
  return (lines[lineNumber - 1] ?? '').trim();
}

function linesContaining(source, regex) {
  const lines = new Set();
  for (const match of source.matchAll(regex)) lines.add(lineOf(source, match.index ?? 0));
  return [...lines].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// In-memory storage domain (structural copy of the real contract)
// ---------------------------------------------------------------------------

/**
 * Persistent store: Map<tableName, Map<key, record>>. Keeping the same Map
 * object across fake contexts is the resume/reload simulation. The real
 * backend is durable JSON; the shape is deliberately simple and inspectable.
 */
function recordsMap(store, tableName = TABLE_NAME) {
  let map = store.get(tableName);
  if (map === undefined) {
    map = new Map();
    store.set(tableName, map);
  }
  if (!(map instanceof Map)) {
    throw new Error(`fake store: table ${JSON.stringify(tableName)} is not a Map`);
  }
  return map;
}

/**
 * The real storage-domain facility refuses a second open of a name until the
 * first domain closes. Track that per backing store so forgetting to include
 * `close()` in plugin cleanup is caught, not hidden by a fresh facility.
 */
const ACTIVE_DOMAINS_BY_STORE = new WeakMap();

function createFakeStorage(store) {
  let active = ACTIVE_DOMAINS_BY_STORE.get(store);
  if (active === undefined) {
    active = new Set();
    ACTIVE_DOMAINS_BY_STORE.set(store, active);
  }
  const openCalls = [];
  const opened = [];

  return {
    openCalls,
    opened,
    activeNames: active,
    async open(spec) {
      openCalls.push(spec);
      if (spec === null || typeof spec !== 'object') {
        throw new TypeError('fake storageDomain.open: spec must be an object');
      }
      if (typeof spec.name !== 'string' || spec.name.length === 0) {
        throw new TypeError('fake storageDomain.open: spec.name must be a non-empty string');
      }
      if (active.has(spec.name)) {
        throw new Error(`fake storageDomain.open: domain '${spec.name}' is already open`);
      }
      active.add(spec.name);
      try {
        const domain = createMemoryDomain(spec, store, () => {
          active.delete(spec.name);
        });
        opened.push(domain);
        return domain;
      } catch (error) {
        active.delete(spec.name);
        throw error;
      }
    },
    get(name) {
      return [...opened].reverse().find((domain) => domain.name === name);
    },
  };
}

function createMemoryDomain(spec, store, onClosed) {
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    throw new TypeError(`fake storageDomain.open: domain '${spec.name}' version must be a non-negative integer`);
  }
  if (spec.tables === null || typeof spec.tables !== 'object') {
    throw new TypeError(`fake storageDomain.open: domain '${spec.name}' must declare tables`);
  }

  // Validate every stored record through the spec's schema, like the real
  // domain does while opening. Only commit the parsed values after all
  // records validate, so a corrupt record aborts the open.
  const loaded = [];
  for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
    if (tableSpec === null || typeof tableSpec !== 'object'
      || tableSpec.valueSchema === null || typeof tableSpec.valueSchema !== 'object'
      || typeof tableSpec.valueSchema.parse !== 'function') {
      throw new TypeError(`fake storageDomain.open: domain '${spec.name}' table '${tableName}' needs a valueSchema.parse`);
    }
    const map = recordsMap(store, tableName);
    const parsed = new Map();
    for (const [key, raw] of map) {
      try {
        parsed.set(key, tableSpec.valueSchema.parse(raw));
      } catch (error) {
        throw new Error(
          `domain '${spec.name}': stored record '${key}' in table '${tableName}' failed schema validation: ${error?.message ?? String(error)}`,
          { cause: error },
        );
      }
    }
    loaded.push({ tableName, schema: tableSpec.valueSchema, map, parsed });
  }
  for (const item of loaded) {
    for (const [key, value] of item.parsed) item.map.set(key, value);
  }

  const domain = {
    name: spec.name,
    spec,
    closed: false,
    closing: false,
    putCount: 0,
    deleteCount: 0,
    getCount: 0,
    closeCalls: 0,
    _chain: Promise.resolve(),
    _tables: new Map(),
    _disposal: undefined,

    _enqueue(job) {
      // Like DomainImpl.enqueue: a closing/closed domain rejects new writes,
      // already-queued writes drain first. One chain per domain preserves
      // call order even though put waits a tick.
      if (domain.closing) {
        return Promise.reject(new Error(`domain '${domain.name}' is closed`));
      }
      const run = domain._chain.then(job, job);
      domain._chain = run.then(() => undefined, () => undefined);
      return run;
    },

    _assertReadable() {
      if (domain.closed) throw new Error(`domain '${domain.name}' is closed`);
    },

    table(name) {
      const table = domain._tables.get(name);
      if (table === undefined) {
        throw new Error(`domain '${domain.name}' declares no table '${name}'`);
      }
      return table;
    },

    close() {
      domain.closeCalls++;
      if (domain._disposal !== undefined) return domain._disposal;
      domain.closing = true;
      domain._disposal = (async () => {
        await domain._chain;
        domain.closed = true;
        onClosed();
      })();
      return domain._disposal;
    },
  };

  for (const { tableName, schema, map } of loaded) {
    const putCalls = [];
    const table = {
      _tableName: tableName,
      putCalls,
      putAttempts: 0,

      get(key) {
        domain._assertReadable();
        domain.getCount++;
        return map.get(key);
      },
      entries() {
        domain._assertReadable();
        domain.getCount++;
        return [...map.entries()][Symbol.iterator]();
      },
      keys() {
        domain._assertReadable();
        domain.getCount++;
        return [...map.keys()][Symbol.iterator]();
      },
      get size() {
        domain._assertReadable();
        return map.size;
      },

      put(key, value) {
        table.putAttempts++;
        return domain._enqueue(async () => {
          // Deliberately validate on put too: the plugin ships a hand-written
          // schema and this exercises it even on the write path.
          const parsed = schema.parse(value);
          await tick();
          map.set(key, parsed);
          putCalls.push({ key, value: parsed });
          domain.putCount++;
        });
      },

      delete(key) {
        return domain._enqueue(async () => {
          await tick();
          const existed = map.delete(key);
          if (existed) domain.deleteCount++;
          return existed;
        });
      },
    };
    domain._tables.set(tableName, table);
  }

  return domain;
}

// ---------------------------------------------------------------------------
// Fake Cordis-like context
// ---------------------------------------------------------------------------

function createFakeContext(options = {}) {
  const store = options.store ?? new Map();
  const state = {
    capacity: { running: 0, limit: options.capacityLimit ?? 3, throwError: undefined },
    rootOfCalls: [],
    capacityCalls: [],
    getSectionOrderCalls: [],
    sections: [],
    sectionEvaluations: [],
    effectRegistrations: [],
    disposeOrder: [],
    provideCalls: [],
  };

  const services = new Map();
  const serviceHistory = [];
  const effects = [];
  const onCalls = [];
  const accessed = new Set();
  const missingAccess = new Set();
  let disposed = false;
  let disposePromise;

  // --- fake subagents service -------------------------------------------
  function rootOf(agent) {
    state.rootOfCalls.push(agent);
    if (agent === null || agent === undefined || typeof agent !== 'object') {
      throw new TypeError('fake subagents.rootOf: expected an Agent object');
    }
    return agent.root !== undefined ? agent.root : agent;
  }

  const subagents = {
    rootOf(agent) {
      return rootOf(agent);
    },
    capacityOf(agent) {
      state.capacityCalls.push(agent);
      const root = rootOf(agent);
      if (agent?.broken === true || root?.broken === true) {
        throw new Error('fake subagents.capacityOf: agent is broken');
      }
      if (state.capacity.throwError !== undefined) throw state.capacity.throwError;
      return { running: state.capacity.running, limit: state.capacity.limit };
    },
  };

  // --- fake systemPrompt service -----------------------------------------
  const systemPrompt = {
    get activeSections() {
      return state.sections.filter((record) => !record.disposed);
    },
    get sections() {
      return state.sections;
    },
    getSectionOrder(name) {
      state.getSectionOrderCalls.push(name);
      if (name === 'TEAM_POLICY') return TEAM_POLICY_ORDER;
      throw new Error(`fake systemPrompt.getSectionOrder: unexpected name ${JSON.stringify(name)}`);
    },
    section(definition) {
      if (definition === null || typeof definition !== 'object') {
        throw new TypeError('fake systemPrompt.section: definition must be an object');
      }
      if (typeof definition.name !== 'string' || definition.name.length === 0) {
        throw new TypeError('fake systemPrompt.section: name must be a non-empty string');
      }
      if (typeof definition.order !== 'number' || !Number.isFinite(definition.order)) {
        throw new TypeError('fake systemPrompt.section: order must be a finite number');
      }
      if (typeof definition.text !== 'function' && typeof definition.text !== 'string') {
        throw new TypeError('fake systemPrompt.section: text must be a string or provider function');
      }
      if (state.sections.some((record) => !record.disposed && record.definition.name === definition.name)) {
        throw new Error(`fake systemPrompt.section: section "${definition.name}" is already registered`);
      }
      const record = {
        definition,
        disposed: false,
        disposeCalls: 0,
        index: state.sections.length,
      };
      state.sections.push(record);
      return () => {
        record.disposeCalls++;
        if (record.disposed) return;
        record.disposed = true;
      };
    },
    /**
     * Directly run a registered section's provider for a test context. This is
     * the harness's stand-in for DSH's assembly; it does not interpolate DSH
     * prompt variables or sort/render the whole prompt.
     */
    evaluate(name, context) {
      const record = state.sections.find((candidate) => !candidate.disposed && candidate.definition.name === name);
      if (record === undefined) {
        throw new Error(`fake systemPrompt.evaluate: no active section named ${JSON.stringify(name)}`);
      }
      const definition = record.definition;
      const result = typeof definition.text === 'function' ? definition.text(context) : definition.text;
      state.sectionEvaluations.push({ name, context, result });
      return result;
    },
  };

  // --- effects / disposal ------------------------------------------------
  function addEffect(fn, label) {
    const entry = {
      label,
      disposed: false,
      disposer: undefined,
      pending: undefined,
      pendingError: undefined,
    };
    effects.push(entry);
    state.effectRegistrations.push({ label });
    let result;
    try {
      result = fn();
    } catch (error) {
      entry.disposed = true;
      entry.error = error;
      throw error;
    }
    if (typeof result === 'function') {
      entry.disposer = result;
    } else if (isThenable(result)) {
      // Support a Promise resolving to a disposer without creating an
      // unhandled rejection if it settles after disposal.
      entry.pending = Promise.resolve(result).then((resolved) => {
        if (typeof resolved !== 'function') return;
        if (entry.disposed) {
          try {
            const late = resolved();
            if (isThenable(late)) late.catch(() => {});
          } catch {
            // Disposal already happened; late cleanup errors are not attributable.
          }
          return;
        }
        entry.disposer = resolved;
      }).catch((error) => {
        entry.pendingError = error;
      });
    } else if (result !== undefined && result !== null) {
      entry.invalidReturn = result;
    }
    return entry;
  }

  async function disposeEntry(entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    if (entry.pending !== undefined) await entry.pending;
    if (entry.pendingError !== undefined) throw entry.pendingError;
    if (typeof entry.disposer === 'function') {
      const result = entry.disposer();
      if (isThenable(result)) await result;
    }
  }

  function effect(fn, label = 'anonymous effect') {
    if (typeof fn !== 'function') throw new TypeError('fake ctx.effect: fn must be a function');
    const entry = addEffect(fn, label);
    return () => disposeEntry(entry);
  }

  function provide(name, value) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('fake ctx.provide: name must be a non-empty string');
    }
    services.set(name, value);
    const record = { name, value, active: true };
    serviceHistory.push(record);
    state.provideCalls.push(record);
    // Cordis registers provide() itself as a fiber effect; doing the same here
    // keeps reverse disposal order faithful (prompt -> provide -> shutdown ->
    // domain close for this plugin).
    const entry = addEffect(
      () => () => {
        if (services.get(name) === value) services.delete(name);
        record.active = false;
      },
      `ctx.provide(${JSON.stringify(name)})`,
    );
    return () => disposeEntry(entry);
  }

  function on(event) {
    onCalls.push({ event });
    throw new Error(`fake ctx.on called unexpectedly (event ${JSON.stringify(event)}); this harness rejects listener registration`);
  }

  function get(name) {
    return services.get(name);
  }

  async function disposeAll() {
    if (disposePromise !== undefined) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const errors = [];
      for (const entry of [...effects].reverse()) {
        if (entry.disposed) continue;
        state.disposeOrder.push(entry.label);
        try {
          await disposeEntry(entry);
        } catch (error) {
          errors.push(error);
        }
      }
      // Defensive removal: every provide has an effect entry above, but if a
      // disposer threw before removing its service, unload must still drop it.
      for (const record of [...serviceHistory].reverse()) {
        if (record.active) {
          if (services.get(record.name) === record.value) services.delete(record.name);
          record.active = false;
        }
      }
      if (errors.length > 0) {
        throw errors.length === 1
          ? errors[0]
          : new AggregateError(errors, 'fake ctx.disposeAll: one or more disposers failed');
      }
    })();
    return disposePromise;
  }

  const storageDomain = createFakeStorage(store);
  const target = {
    storageDomain,
    subagents,
    systemPrompt,
    effect,
    provide,
    get,
    on,
  };

  const ctx = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver);
      if (prop === 'then') return undefined;
      if (prop in t) {
        accessed.add(prop);
        return Reflect.get(t, prop, receiver);
      }
      missingAccess.add(prop);
      return undefined;
    },
  });

  const fake = {
    ctx,
    store,
    state,
    services,
    provided: serviceHistory,
    effects,
    storageDomain,
    subagents,
    systemPrompt,
    accessed,
    missingAccess,
    onCalls,
    get(name) {
      return services.get(name);
    },
    get service() {
      return services.get(SERVICE_NAME);
    },
    get disposed() {
      return disposed;
    },
    domain() {
      return storageDomain.opened.at(-1);
    },
    table() {
      const domain = storageDomain.opened.at(-1);
      if (domain === undefined) throw new Error('fake: no domain has been opened');
      return domain.table(TABLE_NAME);
    },
    disposeAll,
  };
  return fake;
}

// ---------------------------------------------------------------------------
// Static source inspection helpers
// ---------------------------------------------------------------------------

/**
 * Replace comments and string/template literal bodies with spaces, preserving
 * offsets and newlines so executable-code checks can be line-attributed.
 * Limitation: template-literal `${...}` expressions are treated as opaque
 * literal text; regex literals are not tokenized. The inspected plugin uses
 * neither inside executable logic (the default guidance template has no
 * interpolation expressions), so this is sufficient here.
 */
function maskNonCode(source) {
  const out = source.split('');
  const blank = (index) => {
    const char = source[index];
    if (char !== '\n' && char !== '\r') out[index] = ' ';
  };
  let mode = 'code';
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (mode === 'code') {
      if (char === '/' && next === '/') {
        blank(i);
        blank(i + 1);
        i++;
        mode = 'line-comment';
      } else if (char === '/' && next === '*') {
        blank(i);
        blank(i + 1);
        i++;
        mode = 'block-comment';
      } else if (char === "'" || char === '"') {
        blank(i);
        mode = char === "'" ? 'single' : 'double';
      } else if (char === '`') {
        blank(i);
        mode = 'template';
      }
    } else if (mode === 'line-comment') {
      if (char === '\n' || char === '\r') mode = 'code';
      else blank(i);
    } else if (mode === 'block-comment') {
      if (char === '*' && next === '/') {
        blank(i);
        blank(i + 1);
        i++;
        mode = 'code';
      } else {
        blank(i);
      }
    } else if (mode === 'single' || mode === 'double') {
      if (char === '\\') {
        blank(i);
        i++;
        if (i < source.length) blank(i);
      } else if ((mode === 'single' && char === "'") || (mode === 'double' && char === '"')) {
        blank(i);
        mode = 'code';
      } else {
        blank(i);
      }
    } else if (mode === 'template') {
      if (char === '\\') {
        blank(i);
        i++;
        if (i < source.length) blank(i);
      } else if (char === '`') {
        blank(i);
        mode = 'code';
      } else {
        blank(i);
      }
    }
  }
  return out.join('');
}

function extractDefaultTemplate(source) {
  const match = source.match(/const\s+DEFAULT_GUIDANCE_TEMPLATE\s*=\s*`([\s\S]*?)`/);
  if (match === null) {
    throw new Error('static check: could not locate `const DEFAULT_GUIDANCE_TEMPLATE = `...`` in plugin source');
  }
  return match[1];
}

function buildSourceInfo(source) {
  const code = maskNonCode(source);
  let defaultTemplate;
  let defaultTemplateError;
  try {
    defaultTemplate = extractDefaultTemplate(source);
  } catch (error) {
    defaultTemplateError = error;
  }
  return { source, code, defaultTemplate, defaultTemplateError };
}

// ---------------------------------------------------------------------------
// Module load + direct apply helpers
// ---------------------------------------------------------------------------

async function applyWithTimeout(mod, fake, config, label) {
  const promise = arguments.length >= 3 && config !== undefined
    ? mod.apply(fake.ctx, config)
    : mod.apply(fake.ctx);
  return withTimeout(promise, TEST_TIMEOUT_MS, label);
}

// ---------------------------------------------------------------------------
// Case runner
// ---------------------------------------------------------------------------

function createCaseEnv() {
  const fakes = [];
  const cleanupErrors = [];
  return {
    fakes,
    cleanupErrors,
    fake(options) {
      const fake = createFakeContext(options);
      fakes.push(fake);
      return fake;
    },
    async cleanup() {
      for (const fake of [...fakes].reverse()) {
        try {
          await fake.disposeAll();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
    },
  };
}

const results = [];

async function runCase(id, title, fn) {
  const env = createCaseEnv();
  const beforeErrors = processErrors.length;
  let details = {};
  let error;
  try {
    details = (await withTimeout(fn(env), CASE_TIMEOUT_MS, `case ${id}`)) ?? {};
  } catch (caught) {
    error = caught;
  }
  await env.cleanup();
  if (env.cleanupErrors.length > 0) {
    details.cleanupErrors = env.cleanupErrors.map((entry) => errorText(entry));
    if (error === undefined) {
      error = new Error(`case ${id} cleanup failed: ${env.cleanupErrors.map((entry) => errorText(entry)).join(' | ')}`);
    }
  }
  await flushAsync();
  if (processErrors.length > beforeErrors) {
    const fresh = processErrors.slice(beforeErrors);
    details.processErrors = fresh.map((entry) => errorText(entry.reason));
    if (error === undefined) {
      error = new Error(`unhandled rejection(s) during case ${id}: ${details.processErrors.join(' | ')}`);
    }
  }
  const result = { id, title, status: error === undefined ? 'PASS' : 'FAIL', details, error };
  results.push(result);
  return result;
}

// ---------------------------------------------------------------------------
// Child-process natural-exit probe
// ---------------------------------------------------------------------------

async function runExitProbe() {
  const mod = await import(PLUGIN_URL);
  const fake = createFakeContext();
  try {
    await withTimeout(mod.apply(fake.ctx), TEST_TIMEOUT_MS, 'probe apply');
    const service = fake.get(SERVICE_NAME);
    if (service === undefined) throw new Error('probe: swarmIt service was not provided');
    const root = { id: 'probe-root' };
    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'probe setEnabled');
    const iterator = service.watch(root, undefined);
    const initial = await withTimeout(iterator.next(), TEST_TIMEOUT_MS, 'probe watch initial');
    if (initial.done !== false || initial.value?.enabled !== true) {
      throw new Error(`probe: unexpected initial watch value ${JSON.stringify(initial)}`);
    }
    const pending = iterator.next();
    await tick();
    await withTimeout(fake.disposeAll(), TEST_TIMEOUT_MS, 'probe disposeAll');
    const ended = await withTimeout(pending, TEST_TIMEOUT_MS, 'probe pending watch after dispose');
    if (ended.done !== true) throw new Error(`probe: pending watch did not end on dispose: ${JSON.stringify(ended)}`);
  } finally {
    if (!fake.disposed) {
      try {
        await fake.disposeAll();
      } catch {
        // Preserve the original probe error.
      }
    }
  }
  // No process.exit(): a referenced timer/handle left by the plugin or fake
  // would keep this child alive until the parent's spawnSync timeout fires.
  console.log(PROBE_MARKER);
}

// ---------------------------------------------------------------------------
// Test cases
// ---------------------------------------------------------------------------

async function runCases(mod, sourceInfo) {
  const { defaultTemplate } = sourceInfo;

  // 1 ----------------------------------------------------------------------
  await runCase(1, 'exports: named apply, inject array, activation resolves', async (env) => {
    check(typeof mod.apply === 'function', 'module must export a named apply function');
    check(Array.isArray(mod.inject), 'module must export inject as an array');
    const inject = [...mod.inject];
    check(
      inject.length === INJECT_EXPECTED.length && INJECT_EXPECTED.every((name) => inject.includes(name)),
      `inject must be exactly ${JSON.stringify(INJECT_EXPECTED)} (order-insensitive); got ${JSON.stringify(inject)}`,
    );
    const code = sourceInfo.code;
    for (const name of INJECT_EXPECTED) {
      check(
        new RegExp(`\\bctx\\.${escapeRegExp(name)}\\b`).test(code),
        `inject "${name}" is not read as ctx.${name} in executable code`,
      );
    }
    const receivers = new Set([...code.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]));
    for (const apiMethod of ['effect', 'provide', 'get', 'on']) receivers.delete(apiMethod);
    const undeclared = [...receivers].filter((name) => !inject.includes(name));
    check(
      undeclared.length === 0,
      `executable code reads ctx.${undeclared.join(', ctx.')}, but inject does not declare them`,
    );

    const fake = env.fake();
    await applyWithTimeout(mod, fake, undefined, 'case1 apply');
    // `subagents` is read lazily by the service methods, so exercise one
    // reading call before checking that every injected name was accessed.
    const activationService = fake.get(SERVICE_NAME);
    check(activationService !== undefined, 'apply must provide the swarmIt service');
    activationService.isEnabled({ id: 'root-case1' });
    for (const name of inject) {
      check(fake.accessed.has(name), `injected service "${name}" was not actually read during activation`);
    }
    return {
      module: PLUGIN_PATH,
      apply: typeof mod.apply,
      inject,
      defaultExportPresent: Object.hasOwn(mod, 'default'),
      activation: 'resolved',
      accessedDuringApply: [...fake.accessed].sort(),
    };
  });

  // 2 ----------------------------------------------------------------------
  await runCase(2, 'default OFF; remote binding/markers; no tools, session, or listener', async (env) => {
    const fake = env.fake();
    await applyWithTimeout(mod, fake, undefined, 'case2 apply');
    const service = fake.get(SERVICE_NAME);
    check(service !== undefined && service !== null, 'apply must provide the swarmIt service');
    const root = { id: 'root-off' };
    const child = { id: 'child-off', root };
    check(service.isEnabled(root) === false, 'default state must be OFF for a root');
    check(service.isEnabled(child) === false, 'default state must be OFF for a child sharing the root');

    const domain = fake.domain();
    check(domain !== undefined, 'apply must open the storage domain');
    const table = domain.table(TABLE_NAME);
    check(table.size === 0, `default OFF must not persist a record; table size was ${table.size}`);
    check(domain.putCount === 0, `default OFF must not put; putCount was ${domain.putCount}`);

    const binding = service.typertRemote;
    check(binding !== null && typeof binding === 'object', 'service.typertRemote must exist');
    check(binding.service === service, 'typertRemote.service must be the exact provided service object');
    check(binding.serviceKey === SERVICE_NAME, `typertRemote.serviceKey must be ${SERVICE_NAME}; got ${JSON.stringify(binding.serviceKey)}`);
    check(binding.namespace === SERVICE_NAME, `typertRemote.namespace must be ${SERVICE_NAME}; got ${JSON.stringify(binding.namespace)}`);

    const prototype = Object.getPrototypeOf(service);
    check(prototype !== null && typeof prototype === 'object', 'service must have a prototype');
    const descriptor = Object.getOwnPropertyDescriptor(prototype, MARKER_KEY);
    check(descriptor !== undefined, `service prototype must own the marker ${MARKER_KEY}`);
    const marker = descriptor.value;
    check(marker !== null && typeof marker === 'object', 'remote marker must be an object');
    check(marker.version === 1, `remote marker version must be 1; got ${JSON.stringify(marker.version)}`);
    check(Array.isArray(marker.methods), 'remote marker methods must be an array');
    const methods = new Map(marker.methods.map((entry) => [entry.method, entry]));
    const setMarker = methods.get('setEnabled');
    const watchMarker = methods.get('watch');
    check(setMarker !== undefined, 'remote marker must include setEnabled');
    check(setMarker.invocation?.kind === 'direct', `setEnabled marker must be a direct invocation; got ${JSON.stringify(setMarker.invocation)}`);
    check(setMarker.mode === undefined, `setEnabled marker must not be a stream; mode was ${JSON.stringify(setMarker.mode)}`);
    check(watchMarker !== undefined, 'remote marker must include watch');
    check(watchMarker.invocation?.kind === 'direct', `watch marker must be a direct invocation; got ${JSON.stringify(watchMarker.invocation)}`);
    check(watchMarker.mode === 'stream', `watch marker must be mode "stream"; got ${JSON.stringify(watchMarker.mode)}`);
    check(typeof prototype.setEnabled === 'function' && typeof prototype.watch === 'function', 'prototype must implement setEnabled and watch');

    // The gateway's SRC fallback derives argument wiring from method source.
    // Check the exact names here so marker/wire drift is caught before install.
    const parameterNames = (fn) => {
      const text = Function.prototype.toString.call(fn);
      const open = text.indexOf('(');
      const close = text.indexOf(')', open + 1);
      return text.slice(open + 1, close).split(',').map((part) => part.trim()).filter(Boolean);
    };
    const setParams = parameterNames(prototype.setEnabled);
    const watchParams = parameterNames(prototype.watch);
    check(setParams.join(',') === 'agent,enabled,signal', `setEnabled SRC parameters must be agent,enabled,signal; got ${setParams.join(',')}`);
    check(watchParams.join(',') === 'agent,signal', `watch SRC parameters must be agent,signal; got ${watchParams.join(',')}`);

    check(fake.onCalls.length === 0, `apply must not register listeners; ctx.on was called ${fake.onCalls.length} time(s)`);
    check(!fake.missingAccess.has('tools'), 'apply accessed ctx.tools even though no tools service was supplied');
    check(!fake.missingAccess.has('session') && !fake.missingAccess.has('sessions'), 'apply accessed a session service even though none was supplied');

    return {
      defaultRootOff: true,
      defaultChildOff: true,
      tableSize: table.size,
      putCount: domain.putCount,
      remote: {
        serviceIsExactObject: true,
        serviceKey: binding.serviceKey,
        namespace: binding.namespace,
        markerVersion: marker.version,
        setEnabled: { invocation: setMarker.invocation, mode: setMarker.mode ?? null },
        watch: { invocation: watchMarker.invocation, mode: watchMarker.mode },
        srcParameters: { setEnabled: setParams, watch: watchParams },
      },
      onCalls: fake.onCalls.length,
      missingAccess: [...fake.missingAccess].sort(),
      sectionCount: fake.systemPrompt.activeSections.length,
    };
  });

  // 3 ----------------------------------------------------------------------
  await runCase(3, 'setEnabled: root tree sharing, child rejection, idempotent persisted toggles', async (env) => {
    const fake = env.fake();
    await applyWithTimeout(mod, fake, undefined, 'case3 apply');
    const service = fake.get(SERVICE_NAME);
    const domain = fake.domain();
    const table = domain.table(TABLE_NAME);
    const root = { id: 'root-toggle' };
    const child = { id: 'child-toggle', root };

    check(service.isEnabled(root) === false, 'initial state must be OFF');
    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case3 enable root');
    check(service.isEnabled(root) === true, 'root must be enabled after setEnabled(root, true)');
    check(service.isEnabled(child) === true, 'child must follow the root state');
    assert.deepEqual(table.get(root.id), { enabled: true }, 'persisted table record for root must be {enabled:true}');
    check(table.get(child.id) === undefined, 'child must not get its own persisted record');
    check(domain.putCount === 1, `first enable must write once; putCount was ${domain.putCount}`);

    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case3 enable root again');
    check(domain.putCount === 1, `redundant enable must not write again; putCount was ${domain.putCount}`);

    let childError;
    try {
      await withTimeout(service.setEnabled(child, false), TEST_TIMEOUT_MS, 'case3 child attempt');
    } catch (error) {
      childError = error;
    }
    check(childError instanceof Error, 'setEnabled(child, ...) must reject');
    check(/root/i.test(childError.message), `child rejection should explain the root-only rule; got: ${childError.message}`);
    check(service.isEnabled(root) === true && service.isEnabled(child) === true, 'rejected child write must not change the root state');
    check(domain.putCount === 1, `rejected child write must not put; putCount was ${domain.putCount}`);

    await withTimeout(service.setEnabled(root, false), TEST_TIMEOUT_MS, 'case3 disable root');
    check(service.isEnabled(root) === false, 'root must be disabled after setEnabled(root, false)');
    check(service.isEnabled(child) === false, 'child must follow the root back to disabled');
    assert.deepEqual(table.get(root.id), { enabled: false }, 'persisted table record after disable must be {enabled:false}');
    check(domain.putCount === 2, `disable must write once; putCount was ${domain.putCount}`);

    await withTimeout(service.setEnabled(root, false), TEST_TIMEOUT_MS, 'case3 disable root again');
    check(domain.putCount === 2, `redundant disable must not write again; putCount was ${domain.putCount}`);

    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case3 enable root again after disable');
    check(service.isEnabled(root) === true && service.isEnabled(child) === true, 'toggling back on must work');
    check(domain.putCount === 3, `toggle back on must write once; putCount was ${domain.putCount}`);

    return {
      initialOff: true,
      rootEnabled: true,
      childSharesRoot: true,
      persistedRecord: { enabled: true },
      childWriteRejected: true,
      putCounts: { afterFirstEnable: 1, afterRepeatEnable: 1, afterChildReject: 1, afterDisable: 2, afterRepeatDisable: 2, afterReenable: 3 },
    };
  });

  // 4 ----------------------------------------------------------------------
  await runCase(4, 'prompt section: unique name/order, live limit, fail-safe, custom and invalid config', async (env) => {
    const fake = env.fake();
    await applyWithTimeout(mod, fake, undefined, 'case4 apply default');
    const service = fake.get(SERVICE_NAME);
    check(service !== undefined, 'case4: service missing after apply');
    const root = { id: 'root-prompt' };
    const child = { id: 'child-prompt', root };

    const active = fake.systemPrompt.activeSections;
    check(active.length === 1, `expected exactly one active prompt section after apply, got ${active.length}`);
    const definition = active[0].definition;
    const sectionName = definition.name;
    check(typeof sectionName === 'string' && sectionName.length > 0, 'prompt section name must be a non-empty string');
    check(!RESERVED_SECTION_NAMES.has(sectionName), `prompt section name ${JSON.stringify(sectionName)} collides with a known built-in section`);
    check(!/^tool:/.test(sectionName), `prompt section name ${JSON.stringify(sectionName)} collides with the tool section namespace`);
    const orderRequests = [...fake.state.getSectionOrderCalls];
    check(orderRequests.includes('TEAM_POLICY'), `getSectionOrder('TEAM_POLICY') was not requested; requests: ${JSON.stringify(orderRequests)}`);
    check(definition.order === TEAM_POLICY_ORDER, `section order must be TEAM_POLICY (${TEAM_POLICY_ORDER}); got ${definition.order}`);
    check(typeof definition.text === 'function', 'section.text must be a live provider function');
    const evaluate = (context) => fake.systemPrompt.evaluate(sectionName, context);

    check(evaluate({ agent: root }) === '', 'root OFF must yield an empty prompt');
    check(evaluate({ agent: child }) === '', 'child OFF must yield an empty prompt');
    check(evaluate({}) === '', 'assembly with no agent must yield an empty prompt');

    fake.state.capacity.limit = 3;
    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case4 enable root');
    const capacityCallsBefore = fake.state.capacityCalls.length;
    const text3 = evaluate({ agent: root });
    check(fake.state.capacityCalls.length === capacityCallsBefore + 1, 'prompt evaluation must read capacityOf live exactly once');
    check(typeof text3 === 'string' && text3.length > 0, 'enabled root must yield a non-empty prompt');
    check(text3.includes('3'), 'prompt at limit 3 must contain "3"');
    check(!text3.includes('{{limit}}'), 'prompt at limit 3 must not contain the literal placeholder {{limit}}');
    check(!/\b8\b/.test(text3), 'prompt at limit 3 must not contain an accidental hardcoded 8');
    check(!/\beight\b/i.test(text3), 'prompt at limit 3 must not contain an accidental hardcoded "eight"');
    check(/same assistant message/i.test(text3), 'prompt must instruct issuing subagent calls in the same assistant message');
    check(/limit/i.test(text3), 'prompt must mention the limit');
    check(/\bslots?\b/i.test(text3), 'prompt must mention slots');
    if (defaultTemplate === undefined) {
      throw new Error(`case4 cannot verify default template: ${errorText(sourceInfo.defaultTemplateError)}`);
    }
    const expected3 = defaultTemplate.split('{{limit}}').join('3');
    check(text3 === expected3, `default prompt at limit 3 must equal DEFAULT_GUIDANCE_TEMPLATE with {{limit}} -> 3`);
    check(!text3.includes('8'), 'default prompt at limit 3 must not contain digit 8 at all');

    const orderCallsBefore = fake.state.getSectionOrderCalls.length;
    const activeBefore = fake.systemPrompt.activeSections;
    const definitionBefore = activeBefore[0].definition;
    fake.state.capacity.limit = 11;
    const text11 = evaluate({ agent: root });
    check(text11.includes('11'), 'prompt at limit 11 must contain "11"');
    check(!text11.includes('3'), 'prompt at limit 11 must not still contain "3"');
    check(!text11.includes('{{limit}}'), 'prompt at limit 11 must not contain the literal placeholder {{limit}}');
    check(text11 !== text3, 'prompt text must change when capacity limit changes');
    const expected11 = defaultTemplate.split('{{limit}}').join('11');
    check(text11 === expected11, 'default prompt at limit 11 must equal DEFAULT_GUIDANCE_TEMPLATE with {{limit}} -> 11');
    check(fake.state.getSectionOrderCalls.length === orderCallsBefore, 're-evaluating the prompt must not re-resolve section order');
    check(
      fake.systemPrompt.activeSections.length === 1 && fake.systemPrompt.activeSections[0].definition === definitionBefore,
      're-evaluating the prompt must not re-register the section',
    );
    check(evaluate({ agent: child }) === text11, 'an enabled child must receive the same root guidance at the live limit');

    // Fail-safe behavior.
    root.broken = true;
    let brokenText;
    try {
      brokenText = evaluate({ agent: root });
    } catch (error) {
      throw new Error(`prompt evaluation must fail safe when the root is broken, but threw: ${errorText(error)}`);
    }
    check(brokenText === '', 'a broken root must yield an empty prompt safely');
    delete root.broken;
    fake.state.capacity.throwError = new Error('fake capacity failure');
    let throwingText;
    try {
      throwingText = evaluate({ agent: root });
    } catch (error) {
      throw new Error(`prompt evaluation must fail safe when capacityOf throws, but threw: ${errorText(error)}`);
    }
    check(throwingText === '', 'a throwing capacityOf must yield an empty prompt safely');
    delete fake.state.capacity.throwError;
    check(evaluate({ agent: root }) === text11, 'prompt must recover after a transient capacity error');

    // Custom template: exact substitution, including repeated placeholders.
    const customTemplate = 'Fan out to at most {{limit}} subagents in parallel; refill freed slots up to {{limit}}.';
    const customFake = env.fake();
    await applyWithTimeout(mod, customFake, { guidanceTemplate: customTemplate }, 'case4 apply custom');
    const customRoot = { id: 'root-custom' };
    const customService = customFake.get(SERVICE_NAME);
    const customDefinition = customFake.systemPrompt.activeSections[0]?.definition;
    check(customDefinition !== undefined, 'custom-config activation must register a prompt section');
    check(customFake.systemPrompt.evaluate(customDefinition.name, { agent: customRoot }) === '', 'custom template with root OFF must yield an empty prompt');
    customFake.state.capacity.limit = 3;
    await withTimeout(customService.setEnabled(customRoot, true), TEST_TIMEOUT_MS, 'case4 enable custom root');
    const custom3 = customFake.systemPrompt.evaluate(customDefinition.name, { agent: customRoot });
    const expectedCustom3 = customTemplate.split('{{limit}}').join('3');
    check(custom3 === expectedCustom3, `custom prompt at limit 3 must be exactly substituted; expected ${JSON.stringify(expectedCustom3)}, got ${JSON.stringify(custom3)}`);
    customFake.state.capacity.limit = 11;
    const custom11 = customFake.systemPrompt.evaluate(customDefinition.name, { agent: customRoot });
    const expectedCustom11 = customTemplate.split('{{limit}}').join('11');
    check(custom11 === expectedCustom11, `custom prompt at limit 11 must be exactly substituted; expected ${JSON.stringify(expectedCustom11)}, got ${JSON.stringify(custom11)}`);

    // Invalid config must reject before mounting anything.
    const invalidConfigs = [
      { label: 'missing placeholder', config: { guidanceTemplate: 'Fan out to every available subagent.' } },
      { label: 'non-string number', config: { guidanceTemplate: 123 } },
      { label: 'non-string null', config: { guidanceTemplate: null } },
      { label: 'empty string', config: { guidanceTemplate: '' } },
      { label: 'whitespace-only', config: { guidanceTemplate: '   \n\t ' } },
    ];
    const invalidMessages = [];
    for (const { label, config } of invalidConfigs) {
      const badFake = env.fake();
      let rejection;
      try {
        await applyWithTimeout(mod, badFake, config, `case4 invalid config (${label})`);
      } catch (error) {
        rejection = error;
      }
      check(rejection instanceof Error, `invalid config (${label}) must reject apply, but it resolved`);
      check(/guidanceTemplate/i.test(rejection.message), `invalid config (${label}) rejection should name guidanceTemplate; got: ${rejection.message}`);
      invalidMessages.push(`${label}: ${rejection.message}`);
      check(badFake.get(SERVICE_NAME) === undefined, `invalid config (${label}) must not provide the swarmIt service`);
      check(badFake.systemPrompt.activeSections.length === 0, `invalid config (${label}) must not register a prompt section`);
      check(badFake.storageDomain.activeNames.size === 0, `invalid config (${label}) left a storage domain open`);
    }

    return {
      sectionName,
      sectionOrder: definition.order,
      orderRequests,
      interpolate: definition.interpolate,
      offRootText: '',
      offChildText: '',
      limit3: { contains3: true, noPlaceholder: true, noHardcoded8: true, imperatives: 'same assistant message / limit / slots', exactDefault: true },
      limit11: { contains11: true, no3: true, noPlaceholder: true, exactDefault: true, liveReadWithoutReregister: true },
      childSharesPrompt: true,
      failSafe: { brokenRoot: brokenText, capacityThrow: throwingText },
      custom: { at3: custom3, at11: custom11 },
      invalidConfigs: invalidMessages,
    };
  });

  // 5 ----------------------------------------------------------------------
  await runCase(5, 'watch stream: initial, live transitions, abort, child shared state', async (env) => {
    const fake = env.fake();
    await applyWithTimeout(mod, fake, undefined, 'case5 apply');
    const service = fake.get(SERVICE_NAME);
    const root = { id: 'root-watch' };
    const child = { id: 'child-watch', root };
    const nextOf = (iterator, label) => withTimeout(iterator.next(), TEST_TIMEOUT_MS, label);

    const ac = new AbortController();
    const iterator = service.watch(root, ac.signal);
    assert.deepEqual(await nextOf(iterator, 'watch initial'), { done: false, value: { enabled: false } }, 'watch must first yield enabled:false');
    const pendingTrue = iterator.next();
    await tick();
    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case5 enable root');
    assert.deepEqual(await withTimeout(pendingTrue, TEST_TIMEOUT_MS, 'watch after enable'), { done: false, value: { enabled: true } }, 'watch must yield enabled:true after enabling root');

    const pendingFalse = iterator.next();
    await tick();
    await withTimeout(service.setEnabled(root, false), TEST_TIMEOUT_MS, 'case5 disable root');
    assert.deepEqual(await withTimeout(pendingFalse, TEST_TIMEOUT_MS, 'watch after disable'), { done: false, value: { enabled: false } }, 'watch must yield enabled:false after disabling root');

    const pendingAbort = iterator.next();
    await tick();
    ac.abort();
    assert.deepEqual(await withTimeout(pendingAbort, TEST_TIMEOUT_MS, 'watch after abort'), { done: true, value: undefined }, 'aborting the signal must end the active watch');
    assert.deepEqual(await nextOf(iterator, 'watch next after done'), { done: true, value: undefined }, 'watch must stay done after abort');

    const preAborted = new AbortController();
    preAborted.abort();
    assert.deepEqual(await nextOf(service.watch(root, preAborted.signal), 'watch pre-aborted'), { done: true, value: undefined }, 'an already-aborted signal must end watch immediately');

    // Child watch sees the shared root state, both initial and changes.
    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case5 enable root for child');
    const childAc = new AbortController();
    const childIterator = service.watch(child, childAc.signal);
    assert.deepEqual(await nextOf(childIterator, 'child watch initial true'), { done: false, value: { enabled: true } }, 'child watch must read the shared root state');
    const pendingChildFalse = childIterator.next();
    await tick();
    await withTimeout(service.setEnabled(root, false), TEST_TIMEOUT_MS, 'case5 disable root for child');
    assert.deepEqual(await withTimeout(pendingChildFalse, TEST_TIMEOUT_MS, 'child watch after disable'), { done: false, value: { enabled: false } }, 'child watch must follow root changes');
    childAc.abort();
    assert.deepEqual(await withTimeout(childIterator.next(), TEST_TIMEOUT_MS, 'child watch after abort'), { done: true, value: undefined }, 'child watch must end on abort');

    return {
      initialFalse: true,
      afterTrue: true,
      afterFalse: true,
      abortEndsWatch: true,
      staysDone: true,
      preAbortedEndsImmediately: true,
      childSharedInitialTrue: true,
      childFollowsFalse: true,
      childAbortEndsWatch: true,
    };
  });

  // 6 ----------------------------------------------------------------------
  await runCase(6, 'persistence/resume with the same storage Map; schema validation on open', async (env) => {
    const store = new Map();
    const rootId = 'root-persist';
    const root1 = { id: rootId };

    const f1 = env.fake({ store });
    await applyWithTimeout(mod, f1, undefined, 'case6 apply first');
    const s1 = f1.get(SERVICE_NAME);
    check(s1.isEnabled(root1) === false, 'fresh store must default OFF');
    await withTimeout(s1.setEnabled(root1, true), TEST_TIMEOUT_MS, 'case6 first enable');
    check(s1.isEnabled(root1) === true, 'first root must be enabled');
    const d1 = f1.domain();
    check(d1.putCount === 1, `first activation should persist one record; putCount ${d1.putCount}`);
    await withTimeout(f1.disposeAll(), TEST_TIMEOUT_MS, 'case6 dispose first');
    check(d1.closed === true, 'first domain must be closed by disposeAll');
    check(f1.get(SERVICE_NAME) === undefined, 'first service must be removed by disposeAll');
    check(f1.missingAccess.has('session') === false && f1.missingAccess.has('sessions') === false && f1.onCalls.length === 0, 'first activation must not use session/event APIs');

    // Fresh context, fresh Agent object with the same root id, same store.
    const f2 = env.fake({ store });
    await applyWithTimeout(mod, f2, undefined, 'case6 apply resume true');
    const s2 = f2.get(SERVICE_NAME);
    check(s2 !== undefined, 'resumed service must exist');
    const root2 = { id: rootId };
    check(s2.isEnabled(root2) === true, 'resumed context must read the previously saved true value without any session event');
    const d2 = f2.domain();
    check(d2.putCount === 0, `reading saved state on resume must not write; putCount ${d2.putCount}`);

    const resumeAc = new AbortController();
    const resumeIt = s2.watch(root2, resumeAc.signal);
    assert.deepEqual(await withTimeout(resumeIt.next(), TEST_TIMEOUT_MS, 'case6 resume watch initial'), { done: false, value: { enabled: true } }, 'watch after resume must start from persisted true');
    resumeAc.abort();
    await withTimeout(resumeIt.next(), TEST_TIMEOUT_MS, 'case6 resume watch abort');

    await withTimeout(s2.setEnabled(root2, false), TEST_TIMEOUT_MS, 'case6 persisted disable');
    check(s2.isEnabled(root2) === false, 'root must be disabled after persisted disable');
    check(d2.putCount === 1, `disabling after resume must write once; putCount ${d2.putCount}`);
    await withTimeout(f2.disposeAll(), TEST_TIMEOUT_MS, 'case6 dispose resume true');
    check(d2.closed === true, 'resumed domain must close on unload');
    check(f2.missingAccess.has('session') === false && f2.missingAccess.has('sessions') === false && f2.onCalls.length === 0, 'resume must not use session/event APIs');

    const f3 = env.fake({ store });
    await applyWithTimeout(mod, f3, undefined, 'case6 apply resume false');
    const s3 = f3.get(SERVICE_NAME);
    const root3 = { id: rootId };
    check(s3 !== undefined, 'second resumed service must exist');
    check(s3.isEnabled(root3) === false, 'second resume must read the persisted false value');
    const d3 = f3.domain();
    check(d3.putCount === 0, `reading saved false on resume must not write; putCount ${d3.putCount}`);
    await withTimeout(f3.disposeAll(), TEST_TIMEOUT_MS, 'case6 dispose resume false');
    check(d3.closed === true, 'second resumed domain must close on unload');
    check(f3.missingAccess.has('session') === false && f3.missingAccess.has('sessions') === false && f3.onCalls.length === 0, 'second resume must not use session/event APIs');

    // Hand-written schema validation: a corrupt stored record must fail open,
    // leaving no partially mounted service/section/domain.
    recordsMap(store, TABLE_NAME).set('root-corrupt', { enabled: 'yes' });
    const f4 = env.fake({ store });
    let corruptError;
    try {
      await applyWithTimeout(mod, f4, undefined, 'case6 apply corrupt store');
    } catch (error) {
      corruptError = error;
    }
    check(corruptError instanceof Error, 'a stored record with non-boolean enabled must make open reject');
    check(/failed schema validation/i.test(corruptError.message), `corrupt-record open error should name schema validation; got: ${corruptError.message}`);
    check(f4.get(SERVICE_NAME) === undefined, 'failed open must not provide the service');
    check(f4.systemPrompt.activeSections.length === 0, 'failed open must not register a prompt section');
    check(f4.storageDomain.activeNames.size === 0, 'failed open must release the domain name');

    return {
      firstActivationEnabledAndPersisted: true,
      firstPutCount: d1.putCount,
      reopenedReadsTrueWithoutWrite: true,
      reopenedWatchStartsTrue: true,
      reopenedThenDisabled: true,
      secondReopenReadsFalseWithoutWrite: true,
      reopenCount: 3,
      sessionOrEventApisUsed: false,
      corruptRecordRejectedBySchema: true,
      corruptError: corruptError.message,
    };
  });

  // 7 ----------------------------------------------------------------------
  await runCase(7, 'cleanup/unload: active watch ends, domain closes, prompt/service removed, no timers', async (env) => {
    const fake = env.fake();
    await applyWithTimeout(mod, fake, undefined, 'case7 apply');
    const service = fake.get(SERVICE_NAME);
    const boundary = { id: 'root-cleanup' };
    const root = boundary;
    await withTimeout(service.setEnabled(root, true), TEST_TIMEOUT_MS, 'case7 enable root');
    const domain = fake.domain();
    const sectionRecord = fake.systemPrompt.activeSections[0];
    check(sectionRecord !== undefined, 'case7: prompt section must exist before unload');

    const ac = new AbortController();
    const iterator = service.watch(root, ac.signal);
    assert.deepEqual(await withTimeout(iterator.next(), TEST_TIMEOUT_MS, 'case7 watch initial'), { done: false, value: { enabled: true } }, 'case7 initial watch should yield true');
    const pending = iterator.next();
    await tick();

    const errorsBefore = processErrors.length;
    await withTimeout(fake.disposeAll(), TEST_TIMEOUT_MS, 'case7 disposeAll');

    check(domain.closed === true, 'disposeAll must close the storage domain');
    check(domain.closeCalls === 1, `domain.close must be called exactly once; got ${domain.closeCalls}`);
    check(fake.get(SERVICE_NAME) === undefined, 'disposeAll must remove the swarmIt service');
    check(fake.services.size === 0, `disposeAll must leave no provided services; ${fake.services.size} remain`);
    check(fake.systemPrompt.activeSections.length === 0, 'disposeAll must dispose the prompt section');
    check(sectionRecord.disposed === true && sectionRecord.disposeCalls === 1, 'prompt section disposer must be called exactly once');
    check(fake.state.provideCalls.every((record) => record.active === false), 'provided service record must be marked inactive');

    const pendingResult = await withTimeout(pending, TEST_TIMEOUT_MS, 'case7 pending watch after dispose');
    assert.deepEqual(pendingResult, { done: true, value: undefined }, 'an active watch must end when the service unloads');
    assert.deepEqual(await withTimeout(iterator.next(), TEST_TIMEOUT_MS, 'case7 watch after dispose'), { done: true, value: undefined }, 'watch must stay done after unload');

    const disposeOrder = [...fake.state.disposeOrder];
    const promptIndex = disposeOrder.findIndex((label) => /prompt/i.test(label));
    const shutdownIndex = disposeOrder.findIndex((label) => /shutdown/i.test(label));
    const closeIndex = disposeOrder.findIndex((label) => /domain close/i.test(label));
    check(promptIndex >= 0, `prompt effect disposer was not run; order: ${JSON.stringify(disposeOrder)}`);
    check(shutdownIndex > promptIndex, `service shutdown must dispose after the prompt; order: ${JSON.stringify(disposeOrder)}`);
    check(closeIndex > shutdownIndex, `domain close must run after service shutdown; order: ${JSON.stringify(disposeOrder)}`);
    check(fake.state.disposeOrder.length === 4, `expected 4 effect disposals (prompt, provide, shutdown, domain close); got ${JSON.stringify(disposeOrder)}`);

    // Idempotent disposal: a second unload must not re-close or throw.
    await withTimeout(fake.disposeAll(), TEST_TIMEOUT_MS, 'case7 disposeAll again');
    check(domain.closeCalls === 1, 'second disposeAll must not call domain.close again');

    await flushAsync();
    check(processErrors.length === errorsBefore, `unhandled rejections during unload: ${processErrors.slice(errorsBefore).map((entry) => errorText(entry.reason)).join(' | ')}`);

    // Natural-exit probe in a fresh Node process: after apply + enable + a
    // pending active watch + disposeAll, the child must print its marker and
    // exit by itself (no process.exit inside the probe). A referenced timer or
    // handle left behind makes spawnSync hit the timeout instead.
    const probe = spawnSync(process.execPath, [SELF_PATH, PROBE_FLAG], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    let naturalExitProbe;
    if (probe.error !== undefined && (probe.error.code === 'EPERM' || /\bEPERM\b/i.test(probe.error.message))) {
      // Some sandboxes (including the one this harness was developed in)
      // refuse nested child-process creation with EPERM. That is a harness
      // environment limitation, not a plugin defect: the parent process's own
      // natural exit and the final active-resource check still cover timers.
      naturalExitProbe = {
        status: 'skipped',
        reason: 'spawnSync child-process creation is blocked by the sandbox (EPERM)',
      };
    } else {
      check(probe.error === undefined, `cleanup exit probe failed to run: ${probe.error?.message ?? String(probe.error)}`);
      check(probe.status === 0, `cleanup exit probe must exit naturally with code 0; status=${probe.status}, signal=${probe.signal}, stderr=${probe.stderr?.trim() ?? ''}`);
      check((probe.stdout ?? '').includes(PROBE_MARKER), `cleanup exit probe did not print ${PROBE_MARKER}; stdout=${probe.stdout?.trim() ?? ''}`);
      naturalExitProbe = { status: probe.status, marker: PROBE_MARKER };
    }

    return {
      domainClosed: true,
      closeCalls: domain.closeCalls,
      promptDisposed: true,
      serviceRemoved: true,
      activeServicesRemaining: fake.services.size,
      pendingWatchEnded: true,
      watchStaysDone: true,
      disposeOrder,
      secondDisposeIdempotent: true,
      unhandledRejectionsDuringUnload: 0,
      naturalExitProbe,
    };
  });

  // 8 ----------------------------------------------------------------------
  await runCase(8, 'static checks: no hardcoded capacity/8, no tools or event wiring, {{limit}} default', async () => {
    const { source, code, defaultTemplate: template, defaultTemplateError } = sourceInfo;
    check(template !== undefined, `could not extract DEFAULT_GUIDANCE_TEMPLATE: ${errorText(defaultTemplateError)}`);

    // Hardcoded 8 token in executable code (comments/strings ignored by mask).
    const codeEight = [...code.matchAll(/\b8\b/g)].map((match) => lineOf(source, match.index ?? 0));
    check(codeEight.length === 0, `executable code contains a hardcoded 8 token on line(s) ${codeEight.join(', ')}`);

    // Any literal numeric capacity expression in executable code.
    const capacityPatterns = [
      /\b(?:limit|capacity|concurrency|maxActiveSubagents)\w*\s*(?:=|\+=|-=|\*=|\/=|\?\?|\|\|)\s*\d+/gi,
      /\b(?:limit|capacity|concurrency|maxActiveSubagents)\w*\s*[+\-*/]\s*\d+/gi,
      /\b\d+\s*[+\-*/]\s*(?:limit|capacity|concurrency|maxActiveSubagents)\w*/gi,
      /\bMath\.(?:min|max)\([^)]*\b(?:limit|capacity|concurrency|maxActiveSubagents)\w*[^)]*\d+/gi,
    ];
    const capacityFindings = [];
    for (const regex of capacityPatterns) {
      for (const match of code.matchAll(regex)) {
        capacityFindings.push({ line: lineOf(source, match.index ?? 0), match: match[0].trim() });
      }
    }
    check(capacityFindings.length === 0, `executable code appears to hardcode a capacity literal: ${JSON.stringify(capacityFindings)}`);
    const fullSourceEight = [...source.matchAll(/\b8\b/g)].map((match) => ({ line: lineOf(source, match.index ?? 0), text: lineText(source, lineOf(source, match.index ?? 0)) }));
    check(fullSourceEight.length === 0, `source contains a literal 8 token: ${JSON.stringify(fullSourceEight)}`);

    // tools usage is checked in executable code. Comments/guidance text may
    // mention the word "tool" without being an integration.
    const toolsCode = [...code.matchAll(/\btools\b/g)].map((match) => lineOf(source, match.index ?? 0));
    check(toolsCode.length === 0, `executable code uses "tools" on line(s) ${toolsCode.join(', ')}`);
    const toolsFull = linesContaining(source, /\btools\b/g);
    const toolWordLines = linesContaining(source, /\btool\b/gi);

    // No prompt-assemble listener, no session event append, no ctx.on wiring.
    const assembleCode = [...code.matchAll(/system-prompt\/assemble/g)].map((match) => lineOf(source, match.index ?? 0));
    check(assembleCode.length === 0, `executable code references system-prompt/assemble on line(s) ${assembleCode.join(', ')}`);
    const appendCode = [...code.matchAll(/\.append\s*\(/g)].map((match) => lineOf(source, match.index ?? 0));
    check(appendCode.length === 0, `executable code calls .append( on line(s) ${appendCode.join(', ')}`);
    const onCode = [...code.matchAll(/\bctx\s*\.\s*on\b|\.on\s*\(/g)].map((match) => lineOf(source, match.index ?? 0));
    check(onCode.length === 0, `executable code registers a listener with .on( on line(s) ${onCode.join(', ')}`);
    const sessionCtxCode = [...code.matchAll(/\bctx\s*\.\s*sessions?\b/g)].map((match) => lineOf(source, match.index ?? 0));
    check(sessionCtxCode.length === 0, `executable code reads ctx.session(s) on line(s) ${sessionCtxCode.join(', ')}`);

    // Default guidance template checks.
    check(template.includes('{{limit}}'), 'DEFAULT_GUIDANCE_TEMPLATE must contain the {{limit}} placeholder');
    const placeholderCount = (template.match(/\{\{limit\}\}/g) ?? []).length;
    check(placeholderCount >= 1, 'DEFAULT_GUIDANCE_TEMPLATE must contain at least one {{limit}}');
    const templateDigits = [...new Set(template.match(/\d/g) ?? [])];
    const templateEightCount = (template.match(/8/g) ?? []).length;
    check(templateEightCount === 0, `DEFAULT_GUIDANCE_TEMPLATE contains digit 8 (${templateEightCount} occurrence(s)), not tied to the limit placeholder`);
    check(!/\beight\b/i.test(template), 'DEFAULT_GUIDANCE_TEMPLATE contains the word "eight", which looks like a hardcoded capacity');
    check(!/\b8\b/.test(template), 'DEFAULT_GUIDANCE_TEMPLATE contains a standalone 8 token');

    return {
      executableEightTokens: codeEight.length,
      executableCapacityLiteralFindings: capacityFindings,
      fullSourceEightOccurrences: fullSourceEight,
      toolsInExecutableCode: toolsCode.length,
      toolsWordFullSourceLines: toolsFull,
      toolSingularLinesOnlyInCommentsOrTemplate: toolWordLines,
      assembleHookInExecutableCode: assembleCode.length,
      assembleHookFullSourceCommentLines: linesContaining(source, /system-prompt\/assemble/g),
      appendInExecutableCode: appendCode.length,
      ctxOnInExecutableCode: onCode.length,
      ctxSessionInExecutableCode: sessionCtxCode.length,
      defaultTemplate: {
        length: template.length,
        hasPlaceholder: true,
        placeholderOccurrences: placeholderCount,
        digitsFoundInTemplate: templateDigits,
        digitEightOccurrences: templateEightCount,
        wordEight: false,
      },
    };
  });

  // 9 ----------------------------------------------------------------------
  await runCase(9, 'edge cases: omitted/{} config, exact custom template, non-boolean setEnabled', async (env) => {
    const omitted = env.fake();
    const omittedReturn = await applyWithTimeout(mod, omitted, undefined, 'case9 apply(ctx) without config');
    const omittedService = omitted.get(SERVICE_NAME);
    check(omittedService !== undefined, 'apply(ctx) with omitted config must activate');
    const omittedRoot = { id: 'root-edge-omitted' };
    omitted.state.capacity.limit = 3;
    await withTimeout(omittedService.setEnabled(omittedRoot, true), TEST_TIMEOUT_MS, 'case9 enable omitted');
    const omittedDefinition = omitted.systemPrompt.activeSections[0]?.definition;
    check(omittedDefinition !== undefined, 'omitted-config activation must register a prompt section');
    const omittedText = omitted.systemPrompt.evaluate(omittedDefinition.name, { agent: omittedRoot });
    check(omittedText.includes('3') && !omittedText.includes('{{limit}}'), 'omitted-config default prompt must substitute {{limit}}');
    check(omittedText === defaultTemplate.split('{{limit}}').join('3'), 'omitted-config prompt must equal default template substitution');

    const empty = env.fake();
    await applyWithTimeout(mod, empty, {}, 'case9 apply(ctx, {})');
    check(empty.get(SERVICE_NAME) !== undefined, 'apply(ctx, {}) must activate');

    // Exact custom substitution with a second, distinct template.
    const customTemplate = 'parallel={{limit}}/{{limit}}';
    const customFake = env.fake();
    await applyWithTimeout(mod, customFake, { guidanceTemplate: customTemplate }, 'case9 apply custom');
    const customService = customFake.get(SERVICE_NAME);
    const customDefinition = customFake.systemPrompt.activeSections[0]?.definition;
    check(customDefinition !== undefined, 'custom-config activation must register a prompt section');
    const customRoot = { id: 'root-edge-custom' };
    customFake.state.capacity.limit = 7;
    await withTimeout(customService.setEnabled(customRoot, true), TEST_TIMEOUT_MS, 'case9 enable custom');
    const custom7 = customFake.systemPrompt.evaluate(customDefinition.name, { agent: customRoot });
    check(custom7 === 'parallel=7/7', `custom template at limit 7 must be exactly substituted; got ${JSON.stringify(custom7)}`);
    customFake.state.capacity.limit = 2;
    const custom2 = customFake.systemPrompt.evaluate(customDefinition.name, { agent: customRoot });
    check(custom2 === 'parallel=2/2', `custom template at limit 2 must be exactly substituted; got ${JSON.stringify(custom2)}`);

    // Non-boolean setEnabled must reject without writing or changing state.
    const typeFake = env.fake();
    await applyWithTimeout(mod, typeFake, undefined, 'case9 apply type check');
    const typeService = typeFake.get(SERVICE_NAME);
    const typeRoot = { id: 'root-edge-types' };
    const typeDomain = typeFake.domain();
    const typeTable = typeDomain.table(TABLE_NAME);
    const nonBooleans = ['true', 'false', 1, 0, null, undefined, {}, []];
    const typeMessages = [];
    for (const bad of nonBooleans) {
      let rejection;
      try {
        await withTimeout(typeService.setEnabled(typeRoot, bad), TEST_TIMEOUT_MS, `case9 setEnabled(${JSON.stringify(bad)})`);
      } catch (error) {
        rejection = error;
      }
      check(rejection instanceof Error, `setEnabled with non-boolean ${JSON.stringify(bad)} must reject`);
      check(/boolean/i.test(rejection.message), `setEnabled non-boolean rejection should mention boolean; got: ${rejection.message}`);
      typeMessages.push(rejection.message);
      check(typeService.isEnabled(typeRoot) === false, `non-boolean ${JSON.stringify(bad)} must not change state`);
      check(typeDomain.putCount === 0, `non-boolean ${JSON.stringify(bad)} must not write; putCount ${typeDomain.putCount}`);
      check(typeTable.size === 0, `non-boolean ${JSON.stringify(bad)} must leave the table empty`);
    }
    await withTimeout(typeService.setEnabled(typeRoot, true), TEST_TIMEOUT_MS, 'case9 valid enable after rejections');
    check(typeService.isEnabled(typeRoot) === true && typeDomain.putCount === 1, 'valid boolean enable must still work after type rejections');

    return {
      omittedConfig: { activated: true, returned: omittedReturn === undefined ? 'undefined' : typeof omittedReturn, promptExactDefault: true },
      emptyObjectConfig: { activated: true },
      customTemplateExact: { at7: custom7, at2: custom2 },
      nonBooleanRejected: nonBooleans.length,
      nonBooleanValues: nonBooleans.map((value) => value === undefined ? 'undefined' : JSON.stringify(value)),
      nonBooleanMessages: [...new Set(typeMessages)],
      validEnableAfterRejections: true,
    };
  });
}

// ---------------------------------------------------------------------------
// Output + main
// ---------------------------------------------------------------------------

function formatDetail(value) {
  if (typeof value === 'string') return value;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
}

function printResults() {
  const sorted = [...results].sort((a, b) => Number(a.id) - Number(b.id));
  for (const result of sorted) {
    if (result.status === 'PASS') {
      console.log(`PASS  case ${result.id} — ${result.title}`);
    } else {
      console.log(`FAIL  case ${result.id} — ${result.title}`);
      console.log(`      ${errorText(result.error).split('\n').join('\n      ')}`);
    }
    for (const [key, value] of Object.entries(result.details ?? {})) {
      console.log(`      ${key}: ${formatDetail(value)}`);
    }
    console.log('');
  }
}

async function main() {
  console.log('SWARM IT Host plugin — fake-context harness');
  console.log(`plugin: ${PLUGIN_PATH}`);
  console.log(`node:   ${process.version}`);
  console.log('');

  const source = await readFile(PLUGIN_PATH, 'utf8');
  const sourceInfo = buildSourceInfo(source);
  const mod = await import(PLUGIN_URL);
  console.log(`module exports: ${Object.keys(mod).join(', ') || '(none)'}`);
  console.log('');

  await runCases(mod, sourceInfo);

  // Final harness-level timer/resource check. All timers created by
  // withTimeout are cleared before their promises settle; any Timeout/Interval
  // still alive here would be plugin- or platform-owned.
  await flushAsync();
  const resourcesNow = process.getActiveResourcesInfo();
  const lingeringTimers = resourcesNow.filter((name) => /^(?:Timeout|Interval)/i.test(name));
  const case7 = results.find((result) => result.id === 7);
  if (case7 !== undefined) {
    case7.details.finalActiveResources = resourcesNow;
    case7.details.lingeringTimerResources = lingeringTimers;
    if (lingeringTimers.length > 0 && case7.status === 'PASS') {
      case7.status = 'FAIL';
      case7.error = new Error(`lingering timer resources after all tests: ${lingeringTimers.join(', ')}`);
    }
  }
  if (processErrors.length > 0) {
    if (case7 !== undefined && case7.status === 'PASS') {
      case7.status = 'FAIL';
      case7.error = new Error(`unhandled rejections not attributed to a case: ${processErrors.map((entry) => errorText(entry.reason)).join(' | ')}`);
      case7.details.processErrors = processErrors.map((entry) => errorText(entry.reason));
    }
  }

  printResults();

  const sorted = [...results].sort((a, b) => Number(a.id) - Number(b.id));
  const failed = sorted.filter((result) => result.status === 'FAIL');
  const passed = sorted.length - failed.length;
  console.log(`SUMMARY: ${passed}/${sorted.length} cases PASS, ${failed.length} FAIL; unhandledRejections=${processErrors.length}; lingeringTimers=${lingeringTimers.length}`);
  if (failed.length > 0) {
    console.log(`FAILED CASES: ${failed.map((result) => result.id).join(', ')}`);
  }
  console.log('Harness finished writing results; no process.exit() is called so Node must exit naturally.');
  process.exitCode = failed.length === 0 && processErrors.length === 0 ? 0 : 1;
}

try {
  if (IS_PROBE) {
    await runExitProbe();
  } else {
    await main();
  }
} catch (error) {
  console.error(errorText(error));
  process.exitCode = 1;
}
