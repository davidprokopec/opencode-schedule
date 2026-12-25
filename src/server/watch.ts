import { watch } from "node:fs"
import { Effect, Queue, type Scope } from "effect"

/**
 * Runs `sync` whenever the wait store directory changes.
 *
 * The watcher only offers the event to a queue. A fiber in the caller's own
 * context drains that queue. A fiber forked from the watcher callback itself,
 * with `Effect.runFork`, has none of the caller's services, so its log lines,
 * and those of the timers it arms, never reach the log.
 */
export const watchStore = (
  root: string,
  sync: Effect.Effect<void>,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const changes = yield* Effect.acquireRelease(Queue.unbounded<void>(), (queue) =>
      Queue.shutdown(queue),
    )
    yield* Effect.forkIn(
      Effect.gen(function* () {
        for (;;) {
          yield* Queue.take(changes)
          yield* sync
        }
      }),
      yield* Effect.scope,
    )
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const watcher = watch(root, { persistent: false }, () => {
          Queue.offerUnsafe(changes, undefined)
        })
        watcher.on("error", () => {})
        return watcher
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
      (watcher) => Effect.sync(() => watcher?.close()),
    )
  })
