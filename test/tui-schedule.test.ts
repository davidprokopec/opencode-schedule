import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin/tui"
import { ensureSolidTransformPlugin } from "@opentui/solid/bun-plugin"

// See sidebar.test.ts: Solid JSX needs OpenTUI's transform, registered before
// the transformed modules (`tui/index.ts` pulls in `tui/sidebar.tsx`) are loaded.
ensureSolidTransformPlugin()
const { testRender } = await import("@opentui/solid")
const { createStore, produce } = await import("solid-js/store")
const { default: plugin } = await import("../src/tui/index.ts")

type Context = Plugin.Context
type KeymapLayer = ReturnType<Parameters<Context["keymap"]["layer"]>[0]>
type Claim = Parameters<Context["ui"]["slot"]>[0]

const DIRECTORY = "/work/project"
const OTHER_DIRECTORY = "/mnt/d/elsewhere"
const SELECTED = { providerID: "acme", modelID: "acme-large", variant: "high" }

/**
 * A host just real enough for the slash commands: Solid-backed
 * `storage.memory`, the slot registry, the keymap layers, and recording
 * stand-ins for the tab list, the model picker, the dialogs and the client.
 */
type Screen = { readonly type: "home" } | { readonly type: "session"; readonly sessionID: string }

const makeHost = (options: { readonly route: Screen }) => {
  const claims: Claim[] = []
  const layers: KeymapLayer[] = []
  const toasts: Array<Record<string, unknown>> = []
  const openedTabs: string[] = []
  const created: Array<Record<string, unknown>> = []
  let tabsEnabled = true
  let selected: typeof SELECTED | undefined = SELECTED

  // Only the members `setup` and the slash commands touch are provided.
  const context = {
    location: { directory: DIRECTORY },
    data: { location: { default: () => ({ directory: OTHER_DIRECTORY }) } },
    storage: {
      memory: <Value extends object>(_key: string, options: { readonly initial: Value }) => {
        const [state, setState] = createStore<Value>(structuredClone(options.initial))
        return [state, (mutation: (draft: Value) => void) => setState(produce(mutation))] as const
      },
    },
    ui: {
      router: { current: () => options.route },
      slot: (claim: Claim) => {
        claims.push(claim)
        return () => {}
      },
      toast: { show: (input: Record<string, unknown>) => void toasts.push(input) },
      dialog: {
        prompt: async () => undefined,
        clear: () => {},
      },
      tabs: {
        enabled: () => tabsEnabled,
        // Like the host: a disabled tab bar opens nothing and says so.
        open: (sessionID: string) => {
          if (!tabsEnabled) return false
          openedTabs.push(sessionID)
          return true
        },
        list: () => [],
        focus: () => false,
        move: () => false,
        close: () => false,
      },
      model: {
        current: () => selected,
        variant: { list: () => [], set: () => false },
      },
    },
    keymap: { layer: (factory: () => KeymapLayer) => void layers.push(factory()) },
    client: {
      session: {
        create: async (input: Record<string, unknown>) => {
          created.push(input)
          return { id: `ses_created${created.length}` }
        },
        prompt: async () => ({}),
      },
    },
  } as unknown as Context

  return {
    context,
    layers,
    toasts,
    openedTabs,
    created,
    disableTabs: () => {
      tabsEnabled = false
    },
    selectNothing: () => {
      selected = undefined
    },
    claims,
  }
}

/** The slash commands register their keymap layers when the `app` slot renders. */
const scheduleCommand = async (host: ReturnType<typeof makeHost>) => {
  const app = host.claims.find((claim) => "append" in claim && claim.append === "app")
  if (app === undefined || !("render" in app)) throw new Error("the plugin never claimed app")
  // Mounted the way a host would; `keymap.layer` needs a Solid render context.
  mounted.push(await testRender(() => app.render({}), { width: 40, height: 10 }))
  for (const layer of host.layers) {
    const command = layer?.commands?.find((candidate) => candidate.id === "waits.schedule")
    if (command) return command
  }
  throw new Error("the schedule command is not registered")
}

const waitsDirectory = () => join(directory, "opencode-waits", "waits")

const waitFiles = () => readdir(waitsDirectory()).catch(() => [] as string[])

const waitRecord = async (file: string) =>
  JSON.parse(await Bun.file(join(waitsDirectory(), file)).text()) as Record<string, unknown>

/** Runs `/schedule` and returns the name of the wait file it wrote. */
const runSchedule = async (host: ReturnType<typeof makeHost>, input: string): Promise<string> => {
  ;(await scheduleCommand(host)).run(input)
  // The command returns before the wait is written; wait for the file.
  for (let attempt = 0; attempt < 200; attempt++) {
    const [file] = await waitFiles()
    if (file !== undefined) return file
    await Bun.sleep(10)
  }
  throw new Error("no wait was written")
}

let directory: string
let previousData: string | undefined
const cleanups: Array<() => void> = []
const mounted: Array<Awaited<ReturnType<typeof testRender>>> = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "waits-schedule-"))
  previousData = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = directory
  // The plugin refreshes the sidebar on a one second interval; the renderer
  // keeps its own timers.
  spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    delay?: number,
    ...rest: unknown[]
  ) =>
    delay === 1000
      ? 0
      : setTimeout(callback, delay ?? 0, ...rest)) as unknown as typeof setInterval)
  spyOn(globalThis, "clearInterval").mockImplementation((() => {}) as typeof clearInterval)
})

afterEach(async () => {
  for (const view of mounted) await view.dispose()
  mounted.length = 0
  for (const cleanup of cleanups) cleanup()
  cleanups.length = 0
  mock.restore()
  if (previousData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousData
  await rm(directory, { recursive: true, force: true })
})

describe("/schedule on the home screen", () => {
  test("creates the session at the TUI's location with the model selected in the prompt", async () => {
    const host = makeHost({ route: { type: "home" } })
    await plugin.setup(host.context)

    const file = await runSchedule(host, "1hour implement this")

    expect(host.created).toEqual([
      {
        location: { directory: DIRECTORY },
        model: { providerID: "acme", id: "acme-large", variant: "high" },
      },
    ])
    expect(host.toasts.at(-1)?.variant).toBe("success")
    expect(await waitFiles()).toEqual([file])
  })

  test("creates the session without a model when none is selected", async () => {
    const host = makeHost({ route: { type: "home" } })
    host.selectNothing()
    await plugin.setup(host.context)

    await runSchedule(host, "1hour implement this")

    expect(host.created).toEqual([{ location: { directory: DIRECTORY } }])
  })

  test("writes the wait for the session it created and opens a tab for it", async () => {
    const host = makeHost({ route: { type: "home" } })
    await plugin.setup(host.context)

    const file = await runSchedule(host, "1hour implement this")
    const record = await waitRecord(file)

    expect(record.sessionID).toBe("ses_created1")
    expect(host.openedTabs).toEqual(["ses_created1"])
  })

  test("names the session in the toast when tabs are disabled", async () => {
    const host = makeHost({ route: { type: "home" } })
    host.disableTabs()
    await plugin.setup(host.context)

    await runSchedule(host, "1hour implement this")

    expect(host.openedTabs).toEqual([])
    expect(host.toasts.at(-1)).toMatchObject({ sessionID: "ses_created1" })
  })
})

describe("/schedule in a session", () => {
  test("targets the open session and opens nothing", async () => {
    const host = makeHost({ route: { type: "session", sessionID: "ses_open0000000000000000000" } })
    await plugin.setup(host.context)

    const file = await runSchedule(host, "1hour implement this")
    const record = await waitRecord(file)

    expect(record.sessionID).toBe("ses_open0000000000000000000")
    expect(host.created).toEqual([])
    expect(host.openedTabs).toEqual([])
    expect(host.toasts.at(-1)?.sessionID).toBeUndefined()
  })
})
