/**
 * Browser half of the "SWARM IT" plugin.
 *
 * A lazy module factory (classic script, no imports): the only module it may
 * `require` is React. It adds one row to the composer's model menu, after the
 * built-in Agent teamwork row, for root Sessions only. A headless watcher in
 * the composer overlay turns SWARM IT on when an unquoted "swarm it" is typed
 * into the draft (double-quoted occurrences do not trigger it).
 *
 * State is owned by the Host service `swarmIt` and read through its Remote
 * stream. The package has no generated Remote artifact, so this file
 * hand-authors the two consumer descriptors and mounts them explicitly via
 * `ctx.remote.$mount` before exposing the row.
 */
window.__ModuleLoader__.load({
  id: 'dsh-swarm-it',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Locale namespace; the same id is passed as the slot entry's `locale`. */
    const NS = 'swarm-it';

    const en = {
      label: 'SWARM IT',
      tooltip: 'When on, the model assesses task difficulty and chooses a proportionate number of parallel subagents, using the live limit only as a ceiling. Typing swarm it in the composer without double quotes turns it on automatically. Applies to this session and its subagent tree.',
      'state.on': 'On',
      'state.off': 'Off',
      'state.loading': 'Loading…',
      'state.unavailable': 'Unavailable',
      'toggle.failed': 'Could not save the SWARM IT setting. Try again: {message}',
      'watch.failed': 'Could not read the SWARM IT status. Reload the session or try again: {message}',
      'watch.invalid': 'Invalid SWARM IT status update',
      'error.unknown': 'Unknown error',
      'auto.failed': 'SWARM IT could not be enabled automatically. Turn it on from the model menu or try again: {message}',
    };
    const zh = {
      label: 'SWARM IT',
      tooltip: '开启后，模型会评估任务难度并决定适当数量的并行子代理，当前并发上限只作硬上限。在输入框中不带双引号输入 swarm it 会自动开启。按当前根会话生效。',
      'state.on': '开启',
      'state.off': '关闭',
      'state.loading': '加载中…',
      'state.unavailable': '不可用',
      'toggle.failed': '无法保存 SWARM IT 设置，请重试：{message}',
      'watch.failed': '无法获取 SWARM IT 状态，请重新加载会话或重试：{message}',
      'watch.invalid': '无效的 SWARM IT 状态更新',
      'error.unknown': '未知错误',
      'auto.failed': '无法自动开启 SWARM IT，请从模型菜单手动开启或重试：{message}',
    };

    // ---------------------------------------------------------------------
    // Hand-authored Typert Remote descriptors (no generated artifact).
    // Every codec is strict and creates its parser lazily; the Client Gateway
    // only checks `mode === 'strict'`, so no Zod runtime is needed here.
    // ---------------------------------------------------------------------

    function createCodec(typeSymbol, jsonSchema, parse) {
      return {
        mode: 'strict',
        typeSymbol: typeSymbol,
        create: function () {
          return { parse: parse };
        },
        jsonSchema: jsonSchema,
      };
    }

    const strictString = createCodec('@deepseek-ai/dsh-session/types#SessionId', { type: 'string' }, function (value) {
      if (typeof value !== 'string') throw new TypeError('SWARM IT: expected a string');
      return value;
    });

    const strictBoolean = createCodec('boolean', { type: 'boolean' }, function (value) {
      if (typeof value !== 'boolean') throw new TypeError('SWARM IT: expected a boolean');
      return value;
    });

    const strictVoid = createCodec('void', { type: 'null' }, function (value) {
      if (value !== undefined && value !== null) {
        throw new TypeError('SWARM IT: expected no value');
      }
      return undefined;
    });

    const strictState = createCodec(
      'SwarmItState',
      {
        type: 'object',
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled'],
        additionalProperties: false,
      },
      function (value) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          throw new TypeError('SWARM IT: expected a state object');
        }
        if (typeof value.enabled !== 'boolean') {
          throw new TypeError('SWARM IT: expected a boolean "enabled" field');
        }
        return { enabled: value.enabled };
      },
    );

    const contribution = {
      package: 'dsh-swarm-it',
      descriptors: [
        {
          id: 'dsh-swarm-it#swarmIt/setEnabled',
          service: 'swarmIt',
          namespace: 'swarmIt',
          method: 'setEnabled',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent', codec: strictString },
            { name: 'enabled', wire: 'enabled', source: 'json', codec: strictBoolean },
          ],
          cancellation: { parameter: 'signal' },
          result: strictVoid,
        },
        {
          id: 'dsh-swarm-it#swarmIt/watch',
          service: 'swarmIt',
          namespace: 'swarmIt',
          method: 'watch',
          mode: 'stream',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent', codec: strictString },
          ],
          cancellation: { parameter: 'signal' },
          result: strictState,
        },
      ],
    };

    // ---------------------------------------------------------------------
    // Styling. Every selector is uniquely prefixed; colors come only from the
    // host theme tokens. The `<style>` element lives inside the component
    // fragment, so unmounting the row removes it.
    // ---------------------------------------------------------------------

    const CSS = [
      '.swarm-it-row {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  box-sizing: border-box;',
      '  width: 100%;',
      '  height: 34px;',
      '  padding: 0 8px;',
      '  border: 0;',
      '  border-radius: var(--dsw-radius-md, 8px);',
      '  background: transparent;',
      '  color: var(--dsw-alias-label-primary);',
      '  font-family: inherit;',
      '  font-size: 13px;',
      '  font-weight: 400;',
      '  line-height: 20px;',
      '  text-align: start;',
      '  cursor: pointer;',
      '  appearance: none;',
      '}',
      '.swarm-it-row:disabled,',
      '.swarm-it-row[aria-disabled="true"] {',
      '  opacity: 0.5;',
      '  cursor: default;',
      '}',
      '.swarm-it-row:focus-visible {',
      '  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));',
      '  outline-offset: -2px;',
      '  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));',
      '}',
      '.swarm-it-label {',
      '  flex: 1;',
      '  min-width: 0;',
      '  overflow: hidden;',
      '  white-space: nowrap;',
      '  text-overflow: ellipsis;',
      '}',
      '.swarm-it-state {',
      '  flex: none;',
      '  color: var(--dsw-alias-label-tertiary);',
      '  white-space: nowrap;',
      '}',
      '.swarm-it-track {',
      '  flex: none;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  box-sizing: border-box;',
      '  width: 36px;',
      '  height: 20px;',
      '  padding: 2px;',
      '  border-radius: 999px;',
      '  corner-shape: round;',
      '  background: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));',
      '  transition: background-color 150ms ease;',
      '}',
      '.swarm-it-row[data-checked="true"] .swarm-it-track {',
      '  background: var(--dsw-alias-brand-primary);',
      '}',
      '.swarm-it-thumb {',
      '  display: block;',
      '  width: 16px;',
      '  height: 16px;',
      '  border-radius: 999px;',
      '  corner-shape: round;',
      '  background: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base));',
      '  transition: transform 150ms ease;',
      '}',
      '.swarm-it-row[data-checked="true"] .swarm-it-thumb {',
      '  transform: translateX(16px);',
      '}',
      '.swarm-it-row[data-checked="false"] .swarm-it-thumb {',
      '  background: var(--dsw-alias-switch-thumb, var(--dsw-alias-label-tertiary));',
      '}',
      '@media (hover: hover) {',
      '  .swarm-it-row:not(:disabled):not([aria-disabled="true"]):hover {',
      '    background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));',
      '  }',
      '}',
      '@media (prefers-reduced-motion: reduce) {',
      '  .swarm-it-track,',
      '  .swarm-it-thumb {',
      '    transition: none;',
      '  }',
      '}',
    ].join('\n');

    /**
     * True when `text` contains "swarm it" as a word-bounded phrase outside
     * double-quoted spans. Straight, curly, and fullwidth double quotes are
     * recognized. Quoted spans are masked with a non-whitespace sentinel so a
     * quote between "swarm" and "it" cannot make the phrase appear contiguous.
     */
    function hasUnquotedSwarmIt(text) {
      if (typeof text !== 'string' || text.length === 0) return false;
      const masked = [];
      let closingQuote = '';
      let escaped = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (closingQuote !== '') {
          if (escaped) {
            escaped = false;
            continue;
          }
          if (ch === '\\' && closingQuote === '"') {
            escaped = true;
            continue;
          }
          if (ch === closingQuote) closingQuote = '';
          masked.push('\u0001');
          continue;
        }
        if (ch === '"') {
          closingQuote = '"';
          masked.push('\u0001');
          continue;
        }
        if (ch === '\u201c') {
          closingQuote = '\u201d';
          masked.push('\u0001');
          continue;
        }
        if (ch === '\uff02') {
          closingQuote = '\uff02';
          masked.push('\u0001');
          continue;
        }
        masked.push(ch);
      }
      return /\bswarm\s+it\b/i.test(masked.join(''));
    }

    /**
     * Headless composer watcher. It mounts in the always-present overlay list
     * so it can observe the draft without adding a visible control. A trigger
     * fires on a transition from a draft without an unquoted phrase to one
     * with it; restoring an existing draft, editing around an existing phrase,
     * or a manual OFF while the phrase stays in the draft does not re-trigger.
     * The keyword is not stripped from the message.
     */
    function SwarmItAutoEnable(props) {
      const t = props.t;
      const sessionId = props.sessionId;
      const draft = props.useInput(function (state) { return state.draft; });
      const addressedChild = props.useSession(function (snapshot) { return snapshot.subagent !== null; });
      const listedChild = props.useSessions(function (state) {
        const record = state.byId[sessionId];
        return record !== undefined && record.origin === 'subagent';
      });
      const canWrite = props.useSessionAccess(sessionId, 'swarmIt/setEnabled');
      const contextRef = React.useRef({ sessionId: undefined, draft: null });
      const mountedRef = React.useRef(true);
      const pendingRef = React.useRef(false);
      const tRef = React.useRef(t);
      tRef.current = t;

      React.useEffect(function () {
        mountedRef.current = true;
        return function () { mountedRef.current = false; };
      }, []);

      React.useEffect(function () {
        const context = contextRef.current;
        if (context.sessionId !== sessionId) {
          context.sessionId = sessionId;
          context.draft = draft;
          return;
        }
        const previous = context.draft;
        context.draft = draft;
        if (previous === null) return;
        if (!canWrite || addressedChild || listedChild) return;
        if (!hasUnquotedSwarmIt(draft) || hasUnquotedSwarmIt(previous)) return;
        if (pendingRef.current) return;
        pendingRef.current = true;
        void (async function () {
          let failure = null;
          try {
            const result = await props.setEnabled(sessionId, true);
            if (!(result !== null && typeof result === 'object' && result.ok === true)) {
              const detail = result !== null && typeof result === 'object' ? result.error : undefined;
              failure = detail !== null && typeof detail === 'object' && typeof detail.message === 'string'
                ? detail.message
                : tRef.current('error.unknown');
            }
          } catch (error) {
            failure = error instanceof Error && error.message !== ''
              ? error.message
              : tRef.current('error.unknown');
          } finally {
            pendingRef.current = false;
          }
          if (failure === null) return;
          if (mountedRef.current && typeof props.reportFailure === 'function') {
            props.reportFailure(tRef.current('auto.failed', { message: failure }));
          } else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('SWARM IT auto-enable failed: ' + failure);
          }
        })();
      }, [draft, sessionId, canWrite, addressedChild, listedChild, props.setEnabled]);

      return null;
    }

    /**
     * Root-Session gate and access read. These hooks run unconditionally on
     * every render; the remaining hooks live in the child, so a hidden
     * subagent row never changes hook order.
     */
    function SwarmItRow(props) {
      const addressedChild = props.useSession(snapshot => snapshot.subagent !== null);
      const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent');
      // This endpoint is authorized on the Session resource (the agent
      // lookup), so ask the Session-scoped access hook rather than the
      // global one. The owner is always allowed.
      const canWrite = props.useSessionAccess(props.sessionId, 'swarmIt/setEnabled');
      if (addressedChild || listedChild) return null;
      return h(SwarmItControl, {
        sessionId: props.sessionId,
        locked: props.locked,
        reportFailure: props.reportFailure,
        t: props.t,
        setEnabled: props.setEnabled,
        watch: props.watch,
        canWrite: canWrite,
      });
    }

    /**
     * The switch row itself. All state comes from the Remote watch stream,
     * including the state after a successful write; there is no optimistic
     * flip and the menu is not dismissed.
     */
    function SwarmItControl(props) {
      const t = props.t;
      const reportFailure = props.reportFailure;
      const setEnabled = props.setEnabled;
      const watch = props.watch;
      const sessionId = props.sessionId;
      const locked = props.locked === true;
      const canWrite = props.canWrite === true;
      const statusId = React.useId();

      const stateHook = React.useState({ status: 'loading', enabled: false });
      const state = stateHook[0];
      const setState = stateHook[1];
      const pendingHook = React.useState(false);
      const pending = pendingHook[0];
      const setPending = pendingHook[1];

      // Refs keep the watch subscription's dependencies limited to the
      // session and the stable injected `watch` function.
      const tRef = React.useRef(t);
      tRef.current = t;
      const reportFailureRef = React.useRef(reportFailure);
      reportFailureRef.current = reportFailure;

      const pendingRef = React.useRef(false);
      const mountedRef = React.useRef(true);
      React.useEffect(function () {
        mountedRef.current = true;
        return function () {
          mountedRef.current = false;
        };
      }, []);

      React.useEffect(function () {
        const controller = new AbortController();
        let disposed = false;
        let handle = null;
        let reported = false;

        function reportWatchFailure(error) {
          if (reported || disposed || controller.signal.aborted) return;
          reported = true;
          setState({ status: 'unavailable', enabled: false });
          const message = error instanceof Error ? error.message : String(error);
          reportFailureRef.current(tRef.current('watch.failed', { message: message }));
        }

        // Re-subscribing (a new session) starts from the loading state; the
        // initial mount already starts there, so this does not loop.
        setState(function (previous) {
          return previous.status === 'loading' ? previous : { status: 'loading', enabled: false };
        });

        (async function () {
          try {
            handle = watch(sessionId, controller.signal);
            for await (const frame of handle) {
              if (disposed || controller.signal.aborted) break;
              const enabled = frame !== null && typeof frame === 'object' && !Array.isArray(frame)
                ? frame.enabled
                : undefined;
              if (typeof enabled !== 'boolean') {
                throw new Error(tRef.current('watch.invalid'));
              }
              setState(function (previous) {
                if (previous.status === 'ready' && previous.enabled === enabled) return previous;
                return { status: 'ready', enabled: enabled };
              });
            }
            if (!disposed && !controller.signal.aborted) {
              // A clean end (for example, while the plugin is being
              // uninstalled) is not a failure: show unavailable without a
              // toast, so teardown never nags the user.
              setState({ status: 'unavailable', enabled: false });
            }
          } catch (error) {
            // Unmounting the contribution withdraws the method under an
            // in-flight iterator; treat that teardown like an abort instead
            // of reporting a failure the user cannot act on.
            if (error instanceof Error && (
              error.name === 'AbortError'
              || error.message.indexOf('is no longer mounted') !== -1
            )) {
              if (!disposed) setState({ status: 'unavailable', enabled: false });
            } else {
              reportWatchFailure(error);
            }
          } finally {
            if (handle !== null && typeof handle.dispose === 'function') {
              try {
                handle.dispose();
              } catch (ignored) {
                // Already torn down by the cleanup path.
              }
            }
          }
        })();

        return function () {
          disposed = true;
          controller.abort();
          if (handle !== null && typeof handle.dispose === 'function') {
            try {
              handle.dispose();
            } catch (ignored) {
              // Nothing left to cancel.
            }
          }
        };
      }, [sessionId, watch]);

      const ready = state.status === 'ready';
      const checked = ready && state.enabled;
      const blocked = !ready || pending || locked || !canWrite;
      const disabled = !ready || locked || !canWrite;

      const onToggle = React.useCallback(function () {
        if (blocked || pendingRef.current) return;
        const next = !state.enabled;
        pendingRef.current = true;
        setPending(true);
        void (async function () {
          let failure = null;
          try {
            const result = await setEnabled(sessionId, next);
            if (!(result !== null && typeof result === 'object' && result.ok === true)) {
              const error = result !== null && typeof result === 'object' ? result.error : undefined;
              failure = error !== null && typeof error === 'object' && typeof error.message === 'string'
                ? error.message
                : tRef.current('error.unknown');
            }
            // A successful write leaves the row's state to the watch stream,
            // which is authoritative; a local success write must not overwrite
            // a newer frame from another client.
          } catch (error) {
            failure = error instanceof Error && error.message !== ''
              ? error.message
              : tRef.current('error.unknown');
          } finally {
            pendingRef.current = false;
            if (mountedRef.current) setPending(false);
          }
          if (failure !== null && mountedRef.current) {
            reportFailureRef.current(tRef.current('toggle.failed', { message: failure }));
          }
        })();
      }, [blocked, state.enabled, setEnabled, sessionId]);

      const label = t('label');
      const stateText = state.status === 'loading'
        ? t('state.loading')
        : state.status === 'unavailable'
          ? t('state.unavailable')
          : t(state.enabled ? 'state.on' : 'state.off');

      return h(
        React.Fragment,
        null,
        h('style', { key: 'swarm-it-style' }, CSS),
        h(
          'button',
          {
            key: 'swarm-it-button',
            type: 'button',
            role: 'switch',
            'aria-checked': checked,
            'aria-label': label,
            'aria-describedby': statusId,
            'aria-busy': state.status === 'loading' || pending ? true : undefined,
            'aria-disabled': pending ? true : undefined,
            title: t('tooltip'),
            className: 'swarm-it-row',
            'data-checked': checked ? 'true' : 'false',
            'data-status': state.status,
            disabled: disabled,
            onClick: onToggle,
          },
          h('span', { className: 'swarm-it-label' }, label),
          h('span', { className: 'swarm-it-state', id: statusId }, stateText),
          h(
            'span',
            { className: 'swarm-it-track', 'aria-hidden': 'true' },
            h('span', { className: 'swarm-it-thumb' }),
          ),
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // Dictionaries follow the active locale and are removed on unload.
        ctx.effect(function () {
          return ctx.locale.register(NS, { en: en, zh: zh });
        }, 'dsh-swarm-it: dictionaries');

        ctx.inject(['remote'], function (scope) {
          // Mount the hand-authored Remote contribution for this fiber's
          // lifetime; a failed mount surfaces through the plugin error path.
          scope.effect(async function () {
            const dispose = await scope.remote.$mount(contribution);
            return dispose;
          }, 'dsh-swarm-it: remote mount');

          // Only expose the row once the namespace actually exists on the
          // Client Remote service. Disposing the scope removes both.
          scope.inject(['remote.swarmIt'], function (swarmScope) {
            const swarmIt = swarmScope.remote.swarmIt;

            // Stable business face: sessionId is passed explicitly, so these
            // function identities never change between renders or sessions.
            const setEnabled = function (sessionId, enabled, signal) {
              return swarmIt.setEnabled(sessionId, enabled, signal);
            };
            const watch = function (sessionId, signal) {
              return swarmIt.watch(sessionId, signal);
            };

            swarmScope.slots.inject('conversation.input.model.options', function () {
              return swarmScope.slots.register({
                name: 'conversation.input.model.options',
                id: 'swarm-it',
                order: 1,
                locale: NS,
                inject: function () {
                  return { setEnabled: setEnabled, watch: watch };
                },
              }, SwarmItRow);
            });

            // Always-rendered overlay entry: rendering null adds no visible
            // control, while the slot's standard hooks still observe the draft.
            swarmScope.slots.inject('conversation.input.overlay', function () {
              return swarmScope.slots.register({
                name: 'conversation.input.overlay',
                id: 'swarm-it-auto',
                order: 100,
                locale: NS,
                inject: function () {
                  return { setEnabled: setEnabled };
                },
              }, SwarmItAutoEnable);
            });
          });
        });
      },
    };
  },
});
