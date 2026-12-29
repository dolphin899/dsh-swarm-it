# SWARM IT

`dsh-swarm-it` adds a per-root-Session switch that guides the model to size parallel subagent use to task difficulty. It is a small DSH plugin bundle.

中文简介：SWARM IT 在输入区模型按钮的根菜单中、于“智能体团队协作”之后新增一个按根会话保存的开关。开启后，Host 会在系统提示中加入可调优的并发子代理引导；关闭则不注入该引导。在根会话输入框中输入不带双引号的 `swarm it` 也会自动打开该模式。

## Install

Requires a DSH `0.4.1-alpha.1`-compatible runtime (`>=0.4.1-alpha.1 <0.5`). Put this repository directory somewhere accessible, open **Plugins** in DSH, choose **Add plugin**, and select the directory. Enable the plugin row if it is not already active. On a host where the `plugin_manager` tool is available, install the same directory with `action: install_bundle` and its absolute path as `target`.

After it loads, the SWARM IT row appears in each root Session's model menu. The runtime files are `index.js` (Host), `client.js` (Client), and `cordis.patch.yml` (bundle patch).

## What it does

When SWARM IT is **on**, the Host injects a tunable system-prompt section that tells the model to assess the task before choosing how many subagents to use:

- assess task difficulty, uncertainty, and separability; work directly or use only a few subagents for simple tasks;
- for harder work, split only the independent, self-contained subtasks whose parallel execution is useful and verifiable, and choose a number of subagents proportionate to that work;
- issue the chosen subagent calls in the same assistant message, and launch follow-up subagents only when a distinct independent task benefits—never spawn just to fill slots;
- coordinate as a team: use `list_agents` / `send_message` for direct peer updates, keep shared intermediate context in a shared workspace note file, and use the shared task-board tools when they are available;
- avoid overlapping write scopes, wait for and integrate results, and do not delegate trivial sequential work.

In a root Session's composer, adding an unquoted `swarm it` to the draft automatically turns SWARM IT on for that root Session. The keyword stays in the message text; quoted occurrences do not trigger it. See [Auto-enable from the composer](#auto-enable-from-the-composer).

The limit is read live from DSH's subagent capacity service (`ctx.subagents.capacityOf(agent).limit`), which follows the `subagent` host plugin's `maxActiveSubagents` setting (default 8). SWARM IT treats it only as a hard upper bound, not a target. No fixed concurrency number is baked into the guidance, and the plugin does not bypass DSH's capacity enforcement; the supported `maxActiveSubagents` range lets an operator configure the ceiling up to `Number.MAX_SAFE_INTEGER` if they accept the resource risk.

Team coordination is guidance over DSH's existing controls, not a new transport: direct messages use the standard `send_message` tool, shared intermediate context uses ordinary workspace files, and the shared task board is the existing Agent Teams board. The task-board tools are only offered while **Agent Teams** is on; SWARM IT never toggles Agent Teams or adds any agent-facing switch of its own. If the task-board tools are unavailable, the guidance falls back to a shared note file and direct messages.

When SWARM IT is **off**, the prompt section returns an empty string, so the next model step gets no SWARM IT guidance; DSH also appends its default retraction notice on that step. Toggling affects later system-prompt assemblies; system messages already committed to the session log remain there, as with any DSH dynamic prompt section.

SWARM IT is a **user-only switch**. The plugin deliberately exposes no agent tool, so the model cannot toggle it. It is independent of the **Agent teamwork** (智能体团队协作) row: toggling SWARM IT does not change that row or its setting.

## Use it

1. Open a **root Session** and click the model button at the bottom of the composer.
2. In the root menu — the menu with **Model / Effort / Agent teamwork** (模型 / 推理等级 / 智能体团队协作) — choose **SWARM IT**, placed after **Agent teamwork**.
3. Toggle the row to turn it on or off. The menu stays open after toggling.

The row is a `button` with `role="switch"` and `aria-checked`, plus a visible on/off state. Use ArrowUp/ArrowDown to move between menu rows; Tab from the focused model button enters the menu at a row (the host menu treats Tab on a row like activation), and Enter or Space toggles the focused SWARM IT row. Changes are saved through the Host service; a save failure is reported in a transient toast. The row appears immediately; while its state loads it is disabled and shows Loading…; if the state cannot be read it shows Unavailable.

### Auto-enable from the composer

In a **root Session**, the client watches the composer draft. When the draft changes from one without an unquoted `swarm it` phrase to one containing it, the plugin calls the same Host `setEnabled(rootSessionId, true)` operation as the menu switch. Detection is case-insensitive, requires word boundaries around the phrase, and allows whitespace (including a line break) between `swarm` and `it`. Text inside double-quoted spans is ignored: straight `"…"`, curly `“…”`, and fullwidth `＂…＂` quotes. Quotes between the two words also do not count as a match.

The watcher is a headless entry in the always-present `conversation.input.overlay` slot and reads the standard `useInput`, `useSession`, `useSessions`, and `useSessionAccess` props. It runs for root Sessions with write access only. It fires on the transition to a new unquoted occurrence, not on the initial mount: restoring a saved draft, editing elsewhere while the phrase is already present, or manually turning the switch off while the phrase stays in the draft does not turn it back on. Removing the phrase and entering it again re-arms the trigger. Auto-enable writes the same per-root setting as the menu and produces no new event type; the phrase is not stripped from the draft or the sent message.

Because detection happens as you type, the Host call is asynchronous. It normally completes before you send; an immediate Enter in the same instant may race the call. Turn the switch on from the menu first if a message must be guaranteed to use the guidance.

If an automatic enable request fails, the draft is left untouched and the menu switch remains available; the current overlay slot has no failure-toast callback, so the client logs a warning instead (and uses `reportFailure` when a future slot supplies it).

## Scope and persistence

- **Default:** off.
- **Per root Session, not global.** One selection is kept for each root Session.
- **Shared across the subagent tree.** All descendant subagent Sessions follow the root Session's setting. Descendants cannot change it from the UI: the row is hidden for subagent Sessions.
- **Persisted in the plugin's own storage domain**, keyed by root Session id. It is not stored in the session event log and adds no new session event types. The choice survives restarts and session resume.
- **Disable or uninstall:** a live disable or uninstall removes the menu row and the prompt registration; on the next model step DSH records the section as retired if it had been committed. After a process restart without that retirement step, previously committed guidance can remain in resumed history (a DSH prompt-section limitation), so to be certain, turn SWARM IT off and let one model step land before restarting or removing the plugin. Preferences saved by the plugin remain in its storage domain, separate from the session log.
- **Auto-enable** writes the same per-root record and follows the same persistence and subtree-sharing rules.

## Configure `guidanceTemplate`

The plugin row id is `swarm-it`. Its config accepts `guidanceTemplate` (string), a template for the injected prompt section. The placeholder `{{limit}}` is required and is replaced with the live subagent concurrency limit. The bundle's own patch contains the default template.

The row has no Config schema or settings page. To customize it, add a profile-level override for the `swarm-it` row in your profile's `cordis.patch.yml`. A config override replaces the whole `config`, so restate every field; do not edit the bundle's files.

```yaml
- id: swarm-it
  config:
    guidanceTemplate: |
      Assess task difficulty and split only work that genuinely benefits from
      parallel, independent subtasks. Choose the number of subagents to match
      that work; the live limit {{limit}} is a hard ceiling, never a target.
      Avoid overlapping write scopes, wait for and integrate results, and do
      not delegate trivial sequential work.
```

## Limitations

- Settings are per root Session, not global, and the row is visible only in root Sessions.
- A toggle takes effect from the next model step; every subsequent step while enabled receives the guidance, because prompt sections are assembled per step.
- It relies on DSH's subagent tools being available. If none are available, the guidance cannot create subagents.
- It is guidance to the model, not a hard concurrency gate. DSH's subagent service continues to enforce its own limit, and no model is guaranteed to follow the guidance.
- Raising DSH's `maxActiveSubagents` toward `Number.MAX_SAFE_INTEGER` effectively removes the practical ceiling; the guidance still asks the model to choose by task difficulty rather than fill the limit, but high token/CPU use remains an operator risk.
- Auto-enable is as-you-type detection, not a submission hook; an immediate Enter can race the enable round-trip. It also does not fire for subagent Sessions, double-quoted text, or drafts restored on mount; backticks are not treated as double quotes, so `swarm it` inside backticks still triggers it.
- Requires a DSH 0.4.1-alpha.1-compatible runtime: `>=0.4.1-alpha.1 <0.5`. The Client injects the associated Remote service with the current `remote:<namespace>` Cordis key form.

## Development checks

No dependencies are needed. From the repository root:

```text
node tests/host-harness.mjs
node tests/client-auto.test.cjs
```

`tests/host-harness.mjs` is a self-contained fake-Cordis harness for the Host service, persistence, capacity reads, prompt injection, and cleanup. `tests/client-auto.test.cjs` extracts the real phrase detector and auto-enable watcher from `client.js` and drives them with a small React hooks runner. `npm test` runs both.
