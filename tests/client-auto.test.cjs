'use strict';
// Offline behavioural test for the headless auto-enable watcher in ../client.js.
// It extracts the real hasUnquotedSwarmIt + SwarmItAutoEnable functions and
// drives them with a tiny React hooks runner, so no browser is needed.
// Run from the repository root: node tests/client-auto.test.cjs

const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '..', 'client.js'), 'utf8');

const helperStart = source.indexOf('function hasUnquotedSwarmIt(text) {');
const helperEnd = source.indexOf('\n    }\n\n    /**\n     * Headless composer watcher', helperStart);
const watcherStart = source.indexOf('function SwarmItAutoEnable(props) {');
const watcherEnd = source.indexOf('\n    }\n\n    /**\n     * Root-Session gate', watcherStart);
if (helperStart < 0 || helperEnd < 0 || watcherStart < 0 || watcherEnd < 0) {
  throw new Error('could not extract the watcher from client.js');
}
const helperSource = source.slice(helperStart, helperEnd + 6);
const watcherSource = source.slice(watcherStart, watcherEnd + 6);
const factory = new Function('React', helperSource + '\n' + watcherSource + '\nreturn { hasUnquotedSwarmIt, SwarmItAutoEnable };');

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function makeHarness(options = {}) {
  const refs = [];
  let refCursor = 0;
  const effects = [];
  let renderCount = 0;
  let cleanupOnUnmount = [];
  const React = {
    useRef(initial) {
      const index = refCursor++;
      if (!(index in refs)) refs.push({ current: initial });
      return refs[index];
    },
    useEffect(fn, deps) {
      const index = effects.length;
      effects.push({ fn, deps, cleanup: null, ran: false });
    },
  };
  const { SwarmItAutoEnable } = factory(React);
  const calls = [];
  const warns = [];
  const state = {
    sessionId: 'root-1',
    draft: '',
    child: false,
    listedChild: false,
    canWrite: true,
    pending: null,
    nextResult: { ok: true },
  };

  function props() {
    return {
      t: key => key,
      sessionId: state.sessionId,
      useInput: selector => selector({ draft: state.draft }),
      useSession: selector => selector({ subagent: state.child ? { id: 'child' } : null }),
      useSessions: selector => selector({ byId: { [state.sessionId]: { origin: state.listedChild ? 'subagent' : 'root' } } }),
      useSessionAccess: (id, action) => state.canWrite && id === state.sessionId && action === 'swarmIt/setEnabled',
      setEnabled: async (id, enabled) => {
        calls.push({ id, enabled });
        if (state.pending) return state.pending.promise;
        if (state.nextResult && state.nextResult.then) return state.nextResult;
        return state.nextResult;
      },
      reportFailure: message => { if (options.reportFailure) options.reportFailure(message); },
    };
  }

  function render() {
    refCursor = 0;
    effects.length = 0;
    renderCount += 1;
    SwarmItAutoEnable(props());
    const snapshot = effects.slice();
    for (const effect of snapshot) {
      const prev = effectState[snapshot.indexOf(effect)];
      const changed = !effect.ran || !prev || !prev.deps || !effect.deps || effect.deps.length !== prev.deps.length
        || effect.deps.some((dep, i) => !Object.is(dep, prev.deps[i]));
      if (!changed) continue;
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      effect.cleanup = effect.fn();
      effect.ran = true;
      effectState[snapshot.indexOf(effect)] = { deps: effect.deps, cleanup: effect.cleanup };
    }
  }
  const effectState = [undefined, undefined];

  function unmount() {
    for (const effect of effectState) if (effect && typeof effect.cleanup === 'function') effect.cleanup();
  }

  async function flush() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  return { state, calls, warns, render, flush, unmount, react: React, get renderCount() { return renderCount; } };
}

function assert(condition, message) {
  if (!condition) throw new Error('ASSERT: ' + message);
}

(async () => {
  const {
    hasUnquotedSwarmIt,
  } = factory({ useRef() {}, useEffect() {} });

  const phraseCases = [
    ['swarm it', true],
    ['please swarm it.', true],
    ['SWARM IT', true],
    ['swarm\nit', true],
    ['swarm\tit', true],
    ['"swarm it"', false],
    ['say "swarm it" not now', false],
    ['\u201cswarm it\u201d', false],
    ['\uff02swarm it\uff02', false],
    ['"foo" swarm it', true],
    ['swarm "x" it', false],
    ['swarmit', false],
    ['swarming it', false],
    ['swarm item', false],
    ['"unterminated swarm it', false],
    ['`swarm it`', true],
    ['swarm it!', true],
    ['(swarm it)', true],
  ];
  for (const [text, expected] of phraseCases) {
    assert(hasUnquotedSwarmIt(text) === expected, `phrase detection for ${JSON.stringify(text)}`);
  }

  // Main transition flow.
  {
    const h = makeHarness();
    h.render(); // mount: previous draft is seeded; initial state never triggers
    assert(h.calls.length === 0, 'mount does not trigger');
    h.state.draft = 'swarm i';
    h.render(); await h.flush();
    assert(h.calls.length === 0, 'partial phrase does not trigger');
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 1 && h.calls[0].enabled === true && h.calls[0].id === 'root-1', 'new unquoted phrase enables the root');
    h.state.draft = 'swarm it, please';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'editing around existing phrase does not retrigger');
    h.state.draft = 'plain';
    h.render(); await h.flush();
    h.state.draft = '"swarm it"';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'quoted phrase does not trigger');
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 2, 're-entering after a quote-only draft triggers again');
    h.unmount();
  }

  // A restored draft at mount does not turn the switch on.
  {
    const h = makeHarness();
    h.state.draft = 'please swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 0, 'initial restored phrase does not trigger');
    h.state.draft = 'please swarm it now';
    h.render(); await h.flush();
    assert(h.calls.length === 0, 'editing after restored phrase does not retrigger');
    h.unmount();
  }

  // Quoted -> unquoted transition triggers.
  {
    const h = makeHarness();
    h.render();
    h.state.draft = '"swarm it"';
    h.render(); await h.flush();
    assert(h.calls.length === 0, 'quoted text stays quiet');
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'removing the quotes triggers');
    h.unmount();
  }

  // Subagent sessions and missing access never trigger.
  for (const gate of [
    { name: 'addressed subagent', set: s => { s.child = true; } },
    { name: 'listed subagent', set: s => { s.listedChild = true; } },
    { name: 'no write access', set: s => { s.canWrite = false; } },
  ]) {
    const h = makeHarness();
    h.render();
    gate.set(h.state);
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 0, `${gate.name} does not trigger`);
    h.unmount();
  }

  // A failed enable resolves gracefully and reports through reportFailure when supplied.
  {
    let reported;
    const h = makeHarness({ reportFailure: m => { reported = m; } });
    h.state.nextResult = { ok: false, error: { message: 'boom' } };
    h.render();
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'failed enable attempted once');
    assert(reported === 'auto.failed', 'failure is reported when reportFailure is present');
    h.state.draft = 'x';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'failed call is not retried by unrelated edits');
    h.unmount();
  }

  // While a request is pending, another trigger is not doubled.
  {
    const h = makeHarness();
    h.state.pending = deferred();
    h.render();
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'first trigger starts one call');
    h.state.draft = 'swarm i';
    h.render(); await h.flush();
    h.state.draft = 'swarm it again';
    h.render(); await h.flush();
    assert(h.calls.length === 1, 'pending guard blocks a second overlapping call');
    h.state.pending.resolve({ ok: true });
    h.state.pending = null;
    await h.flush();
    h.unmount();
  }

  // Switching sessions does not compare across their drafts.
  {
    const h = makeHarness();
    h.render();
    h.state.sessionId = 'root-2';
    h.state.draft = 'swarm it';
    h.render(); await h.flush();
    assert(h.calls.length === 0, 'first render of another session seeds and does not trigger');
    h.unmount();
  }

  // Compatibility guards for the DSH 0.4 runtime surface.
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert(pkg.engines && pkg.engines.dsh === '^0.4.1-alpha.1', 'engines.dsh targets DSH 0.4.1-alpha.1');
  assert(source.includes("scope.inject(['remote:swarmIt']"), 'Client injects the current remote:<namespace> key');
  assert(!source.includes("scope.inject(['remote.swarmIt']"), 'Client does not use the old dotted remote service key');

  console.log(`PASS: ${phraseCases.length} phrase cases + 7 watcher scenarios`);
})().catch(error => {
  console.error(error.stack || error);
  process.exit(1);
});
