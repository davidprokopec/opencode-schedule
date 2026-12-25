import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Duration, Effect, Logger } from "effect"
import { watchStore } from "../src/server/watch.ts"

/**
 * A real directory and a real watcher. What is under test is where the sync
 * runs, so nothing here may fake the event loop.
 */
describe("watchStore", () => {
  let directory: string
  let runs = 0
  const lines: string[] = []
  const logger = Logger.make((options: Logger.Options<unknown>) => {
    lines.push(String(options.message))
  })

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "waits-watch-"))
    lines.length = 0
    runs = 0
  })

  /** Counts its runs, then logs. The count shows the watcher fired; the log shows where the sync ran. */
  const sync = Effect.sync(() => {
    runs += 1
  }).pipe(Effect.andThen(Effect.logInfo("opencode-schedule: sync ran")))

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  /** Waits in real time until a log line arrives, or gives up after one second. */
  const untilLogged = Effect.gen(function* () {
    for (let attempt = 0; attempt < 20 && lines.length === 0; attempt++) {
      yield* Effect.sleep(Duration.millis(50))
    }
  })

  test("a sync run because the directory changed logs with the logger of the caller", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* watchStore(directory, sync)
        yield* Effect.sleep(Duration.millis(100))
        writeFileSync(join(directory, "w1.json"), "{}")
        yield* untilLogged
      }).pipe(Effect.withLogger(logger), Effect.scoped),
    )

    expect(runs).toBeGreaterThan(0)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.every((line) => line === "opencode-schedule: sync ran")).toBe(true)
  })

  test("stops syncing once the caller's scope closes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* watchStore(directory, sync)
        yield* Effect.sleep(Duration.millis(100))
      }).pipe(Effect.withLogger(logger), Effect.scoped),
    )

    writeFileSync(join(directory, "after-close.json"), "{}")
    await Effect.runPromise(untilLogged)

    expect(runs).toBe(0)
    expect(lines).toEqual([])
  })
})
