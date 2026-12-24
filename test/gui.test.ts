import { describe, expect, test } from "bun:test"
import { type CommandSession, registerWaitCommands } from "../src/gui/commands"
import {
  createSessionScope,
  errorMessage,
  parseWaitArguments,
  remaining,
  unwrapRpcOutput,
} from "../src/gui/utils.ts"

function commandHarness() {
  type Spec = Parameters<typeof registerWaitCommands>[0] extends (spec: infer S) => unknown
    ? S
    : never
  const commands = new Map<string, Spec>()
  const calls: Array<{ method: string; input: Record<string, string>; serverId: string }> = []
  const notices: Array<{ title: string; description?: string; variant?: string }> = []
  const opened: CommandSession[] = []
  let session: CommandSession | undefined
  let fail: unknown
  let output: unknown = true
  registerWaitCommands((command) => commands.set(command.id, command), {
    current: () => session,
    rpc: async (method, input, serverId) => {
      calls.push({ method, input, serverId })
      if (fail !== undefined) throw fail
      return { ok: true, json: { output } }
    },
    open: (target) => opened.push(target),
    toast: (notice) => notices.push(notice),
  })
  return {
    commands,
    calls,
    notices,
    opened,
    setSession: (id?: string, serverId = "server-a") => {
      session = id ? { id, serverId } : undefined
    },
    setOutput: (value: unknown) => {
      output = value
    },
    fail: (cause: unknown) => {
      fail = cause
    },
  }
}

describe("native Rune schedules GUI", () => {
  test("keeps countdown boundary behavior", () => {
    expect(remaining(60_000, 0)).toBe("in 1m")
    expect(remaining(3_600_000, 3)).toBe("in 1h")
    expect(remaining(3_600_400, 0)).toBe("in 1h")
    expect(remaining(3_601_000, 0)).toBe("in 1h")
    expect(remaining(7_199_000, 0)).toBe("in 1h 59m")
    expect(remaining(7_140_001, 0)).toBe("in 1h 59m")
    expect(remaining(7_139_400, 0)).toBe("in 1h 58m")
    expect(remaining(3_599_000, 0)).toBe("in 59m")
    expect(remaining(119_400, 0)).toBe("in 1m")
    expect(remaining(59_400, 0)).toBe("in 59s")
    expect(remaining(0, 1_000)).toBe("in 0s")
  })

  test("parses duration and prompt and rejects missing parts", () => {
    expect(parseWaitArguments("  1hour  implement the fix carefully  ")).toEqual({
      duration: "1hour",
      prompt: "implement the fix carefully",
    })
    expect(parseWaitArguments("")).toBeUndefined()
    expect(parseWaitArguments("1hour")).toBeUndefined()
  })

  test("extracts Error and plain RPC messages with a fallback", () => {
    expect(errorMessage(new Error("boom"), "fallback")).toBe("boom")
    expect(
      errorMessage(
        { type: "invalid_duration", message: 'Invalid duration "soon"', data: {} },
        "fallback",
      ),
    ).toBe('Invalid duration "soon"')
    expect(errorMessage({ type: "x", message: 42 }, "fallback")).toBe("fallback")
    expect(errorMessage({ type: "x", message: "" }, "fallback")).toBe("fallback")
    expect(errorMessage("text", "fallback")).toBe("fallback")
    expect(errorMessage(null, "fallback")).toBe("fallback")
    expect(errorMessage(undefined, "fallback")).toBe("fallback")
  })

  test("unwraps desktop RpcAsync output envelope", () => {
    expect(unwrapRpcOutput({ output: [{ id: "w1" }] })).toEqual([{ id: "w1" }])
    expect(unwrapRpcOutput(undefined)).toBeUndefined()
  })

  test("registers native commands, aliases, and local RPC without prompt dispatch", async () => {
    const harness = commandHarness()
    expect([...harness.commands.keys()].sort()).toEqual([
      "cancel",
      "legacy-wait",
      "legacy-wait-cancel",
      "legacy-wait-list",
      "list",
      "open",
      "wait",
    ])
    expect(harness.commands.get("wait")?.slash).toEqual({ name: "schedule", arguments: true })
    expect(harness.commands.get("cancel")?.slash).toEqual({
      name: "schedule-cancel",
      arguments: true,
    })
    expect(harness.commands.get("list")?.slash).toEqual({ name: "schedule-list", arguments: true })
    expect(harness.commands.get("legacy-wait")?.slash).toEqual({ name: "wait", arguments: true })
    expect(harness.commands.get("legacy-wait-list")?.slash).toEqual({
      name: "wait-list",
      arguments: true,
    })
    expect(harness.commands.get("legacy-wait-cancel")?.slash).toEqual({
      name: "wait-cancel",
      arguments: true,
    })

    harness.setSession("ses-current", "server-b")
    await harness.commands.get("wait")?.run("2hours  send the summary back")
    expect(harness.calls[0]).toEqual({
      method: "schedule",
      input: { sessionID: "ses-current", duration: "2hours", prompt: "send the summary back" },
      serverId: "server-b",
    })
    expect(harness.notices.at(-1)?.title).toBe("Prompt scheduled")
    await harness.commands.get("legacy-wait")?.run("2hours send it")
    expect(harness.calls.at(-1)?.method).toBe("schedule")
    await harness.commands.get("legacy-wait-list")?.run()
    expect(harness.opened).toEqual([{ id: "ses-current", serverId: "server-b" }])
    await harness.commands.get("legacy-wait-cancel")?.run("w123")
    expect(harness.calls.at(-1)?.input).toEqual({ sessionID: "ses-current", id: "w123" })
  })

  test("shows validation and no-session toasts without RPC", async () => {
    const harness = commandHarness()
    await harness.commands.get("wait")?.run("2hours")
    expect(harness.calls).toEqual([])
    expect(harness.notices.at(-1)?.title).toBe("Add a delay and prompt")
    await harness.commands.get("wait")?.run("2hours do it")
    expect(harness.notices.at(-1)?.title).toBe("No session open")
    await harness.commands.get("list")?.run()
    expect(harness.notices.at(-1)?.title).toBe("No session open")
    await harness.commands.get("cancel")?.run("w1")
    expect(harness.notices.at(-1)?.title).toBe("No session open")
  })

  test("cancels by ID/all and reports false, errors, and typed RPC failures", async () => {
    const harness = commandHarness()
    harness.setSession("ses-one")
    await harness.commands.get("cancel")?.run("w123")
    harness.setOutput(false)
    await harness.commands.get("cancel")?.run("not-found")
    expect(harness.notices.at(-1)?.title).toBe("No matching scheduled prompt in this session.")
    harness.setOutput(2)
    await harness.commands.get("cancel")?.run("all")
    expect(harness.calls.map(({ method }) => method)).toEqual(["cancel", "cancel", "cancelAll"])
    expect(harness.notices.at(-1)?.title).toBe("2 scheduled prompts cancelled.")

    harness.fail(new Error("server rejected cancel"))
    await harness.commands.get("cancel")?.run("w123")
    expect(harness.notices.at(-1)?.title).toBe("Could not cancel scheduled prompt")
    expect(harness.notices.at(-1)?.description).toBe("server rejected cancel")
    harness.fail({ type: "invalid_duration", message: 'Invalid duration "soon"', data: {} })
    await harness.commands.get("wait")?.run("soon retry")
    expect(harness.notices.at(-1)?.description).toBe('Invalid duration "soon"')
  })

  test("invalidates old panel completions when session/server changes or panel closes", () => {
    const scope = createSessionScope()
    const first = scope.enter("server-a\nses-a")
    expect(scope.isCurrent("server-a\nses-a", first)).toBe(true)
    const second = scope.enter("server-b\nses-a")
    expect(scope.isCurrent("server-a\nses-a", first)).toBe(false)
    expect(scope.isCurrent("server-b\nses-a", second)).toBe(true)
    scope.enter("panel-closed")
    expect(scope.isCurrent("server-b\nses-a", second)).toBe(false)
    scope.dispose()
  })
})
