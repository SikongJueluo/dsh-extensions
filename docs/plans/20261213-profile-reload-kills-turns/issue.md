# An in-flight turn is interrupted when a setting is written (web profile)

## Environment

- dsh 0.2.2-rc.5 (`latest` as of 2026-12-13), Node 24, NixOS
- The same code paths exist in 0.3.0-rc.1 (checked by reading the published tarballs)

## Symptom

A running turn disappears silently: the session log ends after `developer/message`, with no
`turn/end` and no error event. The UI reports "The DSH process exited before this turn finished".
Other open sessions re-attach at the same moment, and the model menu briefly loses its entries.
The process never restarts (PID constant, no systemd Started/Stopped).

## Observed timeline (2026-12-13, Asia/Shanghai)

| time | event |
| --- | --- |
| 18:27:04.199 | a new conversation is created (`session-9458024b`, 4 seed events only) |
| 18:27:05.809 | the live profile's `cordis.patch.yml` is rewritten (only `ui-settings-general.welcomeNoticeVersion`) |
| 18:27:08.069 | the new session's pending inbox is canceled; its agent is disposed |
| 18:27:09.429 | the new session is re-attached (`session/end-seed`) |
| 18:27:09.698 | another open session (`session-38133221`) is re-attached, 269 ms later |
| 18:27:16.375 | the `auto-continue` plugin (unrelated) is re-applied and injects its restart-resume message |

The same shape recurs at 20:36:45 (another `welcomeNoticeVersion` write, another new
conversation at 20:36:48, three sessions interrupted).

## Control experiment (`scripts/profile-reload-repro.mjs`, run `pnpm repro:profile-reload`)

The script boots `dsh headless` in an isolated `DSH_HOME` with a fake provider that parks its
first request. While the request is in flight it calls `configEditor.edit()` on a volatile row
(`agent-default-model.reasoningEffort`) from inside the same process, then releases the request.

Result: **the turn completes**, and the probe plugin is applied exactly once (no restart).
So the host-side config write and the resulting reconcile are **not sufficient** to interrupt a
turn in a profile without the web/client layer.

## Hypothesis (not yet confirmed)

The remaining difference is the web client. The write targets a **client** plugin row
(`ui-settings-general`); if the client-side plugin tree reloads or the WebSocket generation is
reset, every open session re-attaches and repair closes the turns that were still running.

Two host-side behaviours look suspicious regardless of the trigger:

1. `dsh-hmr` reconciles on the first config event of every process (`lastInputs` starts
   `undefined`), even when the content is unchanged.
2. `dsh-session`'s `openTurnClosers` synthesizes `interrupted` when a session with an open tail
   turn is re-opened, even if the turn is still running in the same process.

## What would help

- Are client-plugin config writes expected to reset the client connection generation?
- Should an in-flight turn survive a profile reconcile? If yes, which layer owns that guarantee?
- Should `interruptedTurnClosers` only apply to turns that are known dead (e.g. after a process
  identity change) instead of any re-open?

## How to capture a live occurrence

```sh
journalctl --user -u dsh-web --since '-10 min' | grep -E 'auto-continue|restart required|changed modules|config-reload'
```

A plugin that logs `apply` / `dispose` with timestamps (the attached probe does this) makes the
reload scope visible; `dsh` logs nothing on a successful reconcile.
