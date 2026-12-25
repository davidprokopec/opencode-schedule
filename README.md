# opencode-schedule

[![CI](https://github.com/davidprokopec/opencode-schedule/actions/workflows/ci.yml/badge.svg)](https://github.com/davidprokopec/opencode-schedule/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/opencode-schedule)](https://www.npmjs.com/package/opencode-schedule)
[![license](https://img.shields.io/npm/l/opencode-schedule)](LICENSE)

Schedule a prompt for later in [OpenCode](https://opencode.ai/docs/). Use a
slash command in the terminal or the **Schedules** panel in Rune Desktop.

```
/schedule 1hour implement this
/schedule 60s run the test suite again
/schedule 2h30m check whether the deploy settled
```

In the terminal and Rune, scheduling doesn't call a model or use tokens while
you wait. When the delay elapses, the plugin
submits the prompt text into the same session as an ordinary user prompt, and
OpenCode acts on it exactly as if you had typed it yourself.

On the home screen there is no session yet, so `/schedule` creates one for the
prompt. It does so the way sending the prompt would: at the location the TUI is
set to, with the model selected in the prompt. The new session gets a tab of
its own, which opens without taking focus. The prompt later runs in that
session under what you chose when scheduling.

Previously published as `opencode-waits` and `opencode2-waits`. To migrate,
replace the old package entry with `opencode-schedule` in `opencode.json(c)`
and remove any old waits entry from `cli.json`. Do not load both packages.
Existing pending schedules and `/wait` commands remain compatible; duration
syntax and behavior are unchanged. The original data directory and internal
plugin identity are retained, so OpenCode may still list the internal ID as
`opencode2-waits`.

## Install

Add `"opencode-schedule"` to the `plugins` array in your global
`~/.config/opencode/opencode.jsonc` or `opencode.json`. Keep any other
plugins you already have.

```json
{
  "plugins": ["opencode-schedule"]
}
```

OpenCode installs the package from npm. This one entry enables the server,
terminal UI (TUI), and Rune panel. You don't need a local checkout, a separate
`npm install`, or an entry in `cli.json`.

Alternatively, let OpenCode add the entry for you:

```sh
opencode plugin add opencode-schedule
```

**Try it:** In an open session, run `/schedule 10m review the latest changes`,
then `/schedule-list`. If the ID is `w1`, cancel it with `/schedule-cancel w1`.

### Upgrading from 0.6.0

If installation failed with `Unsupported engine`, use **0.6.1 or later**.
The plugin now uses OpenCode's built-in OpenTUI, so you can leave
`engine-strict` enabled. If you pinned `"opencode-schedule@0.6.0"` or used
a local preview path, replace that entry with `"opencode-schedule@0.6.1"`
instead of adding a second entry. For an unpinned installation, run
`opencode plugin update opencode-schedule`.

### Delivery options

By default, a scheduled prompt waits for the current turn to finish.
To send it into a running turn instead, replace the package string with
this entry:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-schedule",
      "options": {
        "delivery": "steer",
      },
    },
  ],
}
```

| Option     | Values              | Default | Behaviour                                                                             |
| ---------- | ------------------- | ------- | ------------------------------------------------------------------------------------- |
| `delivery` | `"queue"`, `"steer"` | `queue` | `queue` waits for any turn in progress to finish. `steer` injects into the running turn. |

### Compatibility

Tested with OpenCode `2.6.7`. The desktop panel requires Rune Desktop.
Browser support has not been verified.

Releases are published to npm `latest`, so the plain package name installs
the current stable version.

## Commands

The TUI sidebar shows pending prompts in an expanded Schedules section. Click
its header to collapse or expand it; click a schedule to open its actions.

### Desktop (Rune)

1. In a session, select **+** in the right panel and choose **Schedules**.
   If prompted, allow **Schedules** to call server plugin RPC methods.
2. Enter a delay in **Send after** (for example, `30m`), fill in **Prompt**,
   and select **Schedule prompt**.
3. Check **Upcoming** for the countdown. Select **Delete** on a schedule
   to cancel it. **Delete all schedules** appears when there is more than
   one pending prompt in the session.

The panel refreshes automatically. You can also open it with `/schedule-list`
or **Open Schedules** in the command palette. Edit, reschedule, and send now
are available only in the TUI.

### Slash commands

| Command                 | Effect                                                     |
| ----------------------- | ---------------------------------------------------------- |
| `/schedule <duration> <prompt>` | Schedule `<prompt>` for delivery after `<duration>`. |
| `/schedule-list`        | Show pending scheduled prompts.                             |
| `/schedule-cancel <id>` | Cancel one schedule, e.g. `/schedule-cancel w1`.              |
| `/schedule-cancel all`  | Cancel every schedule pending in this session.               |

The old `/wait`, `/wait-list`, `/wait-cancel` commands remain compatibility
aliases with the same arguments. Cancellation is scoped to the current
session. Desktop lists schedules for the current session; the TUI manager
also groups schedules from other sessions as before.

## Durations

`<duration>` is the first whitespace-separated argument; everything after it is
the prompt.

| Form            | Meaning              |
| --------------- | -------------------- |
| `500ms`         | milliseconds         |
| `60s`, `90sec`  | seconds              |
| `5m`, `5min`    | minutes              |
| `1h`, `1hour`   | hours                |
| `3d`, `3days`   | days                 |
| `1w`            | weeks                |
| `2h30m`         | compound             |
| `1.5h`          | fractional           |
| `60`            | bare number, seconds |

`m` is minutes and `ms` is milliseconds. A bare number is only accepted on its
own, so `1h30` is rejected as ambiguous rather than guessed at. The maximum is
30 days.

## Schedules survive restarts

Closing the terminal or Desktop window doesn't cancel schedules. The OpenCode
server owns the timers and stores each pending prompt as a JSON file under
`$XDG_DATA_HOME/opencode-waits/waits/`. If the server is stopped when a
prompt is due, it submits the prompt when it next starts.

Rate limits at fire time are OpenCode's job, not the plugin's: submitting the
prompt succeeds even while limited, and OpenCode retries the model call itself
with backoff, honouring retry-after. Even if that fails, the prompt stays in
the session as an ordinary message. The plugin only re-arms — after 5m, 15m and
45m — when the prompt cannot be *submitted* at all, such as when the session is
busy with a conflicting operation. If the target session no longer exists, the
wait is dropped.

## How it works

A slash command defined by a *server* plugin is only a prompt template. Running
one submits a prompt and schedules model execution — so it fails exactly when
you are rate limited and most want to defer work.

A **TUI** slash command does not. The prompt matches `/schedule …` and calls the
plugin before any model dispatch, so scheduling costs no model call at all. That
is why the terminal trigger lives in the TUI part. Desktop commands call the
server's typed RPC directly, also without submitting a model prompt.

Timers cannot live there, though: they would die when you close the TUI. So the
TUI half only records the wait to disk, and the **server** half — running in the
background service — owns the timers and delivers the prompt.

The server half exposes `schedule_create`, `schedule_list` and `schedule_cancel`
as tools, with `wait_schedule`, `wait_list` and `wait_cancel` compatibility
aliases, and registers `/schedule`, `/schedule-list` and `/schedule-cancel`
(plus their `/wait` aliases) as server-side
commands. Clients without the TUI or GUI part can use these server commands;
they ask the agent to call the tool and cost one model turn. The TUI and
Desktop GUI parts provide their own model-free command handlers instead.

## Development

Requires [Bun](https://bun.sh).

Source is grouped by plugin surface:

```text
src/
  server/  # timers, commands, tools and RPC handlers
  tui/     # terminal commands, manager and sidebar
  gui/     # Desktop panel, launchers and local commands
  shared/  # contracts, durations and server/TUI persistence
```

Package exports select each surface. Rune loads `src/gui/plugin.toml` through
the `./gui-experimental` export. Only the server runs timers.

```sh
bun install --frozen-lockfile
bun run check   # typecheck, lint, test and check the Rune entry point
```

To run it against a local checkout, install dependencies first, then configure
the package directory:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-schedule"],
}
```

Rune loads the GUI source directly. `bun run build` checks it against the
desktop plugin declarations without emitting a bundle.

## License

MIT
