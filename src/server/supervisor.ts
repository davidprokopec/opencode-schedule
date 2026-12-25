import type { Session } from "@opencode/schema/session"
import { Clock, Duration, Effect, FiberMap, Option, Ref, type Scope } from "effect"
import type { Wait, WaitID } from "../shared/domain.ts"
import * as Store from "../shared/store.ts"
import * as Delivery from "./delivery.ts"

export interface ScheduleInput {
  readonly sessionID: Session.ID
  readonly prompt: string
  readonly duration: Duration.Duration
}

export interface Interface {
  readonly schedule: (input: ScheduleInput) => Effect.Effect<Wait>
  readonly cancel: (sessionID: Session.ID, id: WaitID) => Effect.Effect<Option.Option<Wait>>
  readonly cancelAll: (sessionID: Session.ID) => Effect.Effect<ReadonlyArray<Wait>>
  readonly list: (sessionID: Session.ID) => Effect.Effect<ReadonlyArray<Wait>>
  /** Every pending wait, across sessions. Backs `/wait-list all`. */
  readonly listAll: Effect.Effect<ReadonlyArray<Wait>>
  /**
   * Arms every wait already on disk.
   *
   * Called on startup, and again whenever the store directory changes, so a
   * wait created by the TUI entrypoint is picked up by this process, and an
   * edit to an armed wait replaces its timer.
   */
  readonly sync: Effect.Effect<void>
}

/** Sessions that no longer exist cannot receive a prompt. */
export interface SessionProbe {
  readonly exists: (sessionID: Session.ID) => Effect.Effect<boolean>
}

const byFiringOrder = (waits: Iterable<Wait>): ReadonlyArray<Wait> =>
  [...waits].sort((left, right) => left.firesAt - right.firesAt)

/**
 * Owns the timers for every pending wait.
 *
 * The store on disk is the source of truth; this process holds one fiber per
 * wait id purely to sleep until it is due. Anything already overdue — because
 * OpenCode was not running when it matured — fires immediately.
 *
 * A timer can outlive its record. OpenCode loads the plugin once per
 * location, so several supervisors watch one store and a cancel reaches only
 * one of them. The others keep a timer for the cancelled wait, and the freed
 * id goes to the next wait created. So a timer never acts on the wait it was
 * armed with: when it wakes it reads the record under its id and follows
 * whatever is there.
 */
export const make = (
  store: Store.Interface,
  probe: SessionProbe,
): Effect.Effect<Interface, never, Delivery.Service | Scope.Scope> =>
  Effect.gen(function* () {
    const delivery = yield* Delivery.Service
    const fibers = yield* FiberMap.make<WaitID>()
    // The wait each armed timer follows, by id, so `sync` is idempotent and
    // can run on every filesystem event without duplicating timers. A record
    // that differs from the armed wait, an edit or a new wait on a reused id,
    // replaces the timer.
    const armed = yield* Ref.make(new Map<WaitID, Wait>())
    // Ids being delivered right now. Their timer is left alone until that is
    // over, so a concurrent `sync` can never cut a delivery short.
    const firing = new Set<WaitID>()

    const setArmed = (wait: Wait) => Ref.update(armed, (waits) => new Map(waits).set(wait.id, wait))

    /** Forgets `wait`, unless a different wait has since been armed under its id. */
    const forget = (wait: Wait) =>
      Ref.update(armed, (waits) => {
        if (waits.get(wait.id) !== wait) return waits
        const next = new Map(waits)
        next.delete(wait.id)
        return next
      })

    const forgetID = (id: WaitID) =>
      Ref.update(armed, (waits) => {
        if (!waits.has(id)) return waits
        const next = new Map(waits)
        next.delete(id)
        return next
      })

    const logStoreFailure = (operation: string) => (error: Store.StoreError) =>
      Effect.logError(`opencode-schedule: ${operation}: ${error.display}`)

    const load = store.list.pipe(
      Effect.catch((error) =>
        logStoreFailure("could not read pending waits")(error).pipe(
          Effect.as([] as ReadonlyArray<Wait>),
        ),
      ),
    )

    /**
     * Takes exclusive ownership of a wait before acting on it.
     *
     * Several processes can watch the same store directory — the shared
     * service and a `--standalone` server, say — and each arms its own timer.
     * Removing the record is atomic, so exactly one of them gets `true` and
     * the wait is delivered once.
     */
    const claim = (wait: Wait): Effect.Effect<boolean> =>
      // A `mem-` wait was never persisted, so it has no record to claim and
      // only this process knows about it.
      wait.id.startsWith("mem-")
        ? Effect.succeed(true)
        : store.claim(wait.id).pipe(
            Effect.tap((owned) =>
              owned
                ? Effect.void
                : Effect.logInfo(`opencode-schedule: ${wait.id} was already claimed elsewhere`),
            ),
            // Conservative: a store that cannot be read must never risk a
            // second delivery, so an unknown failure counts as not owned.
            Effect.catch((error) =>
              logStoreFailure("could not claim wait")(error).pipe(Effect.as(false)),
            ),
          )

    /** What lives under an id right now. */
    type Current =
      | { readonly kind: "record"; readonly wait: Wait }
      | { readonly kind: "missing" }
      | { readonly kind: "unreadable" }

    const current = (id: WaitID): Effect.Effect<Current> =>
      store.read(id).pipe(
        Effect.map((contents) => {
          if (contents === undefined) return { kind: "missing" } as const
          const wait = Store.parse(contents)
          return wait === undefined
            ? ({ kind: "unreadable" } as const)
            : ({ kind: "record", wait } as const)
        }),
      )

    /**
     * Delivers a wait that is due.
     *
     * Returns the re-armed attempt to follow when the prompt could not be
     * submitted, and `None` when nothing is left to do for the id.
     */
    const fire = (wait: Wait): Effect.Effect<Option.Option<Wait>> =>
      Effect.gen(function* () {
        const owned = yield* claim(wait)
        if (!owned) return Option.none<Wait>()

        const alive = yield* probe.exists(wait.sessionID)
        if (!alive) {
          // The claim already removed the record, so there is nothing to drop.
          yield* Effect.logInfo(
            `opencode-schedule: dropping ${wait.id}, session ${wait.sessionID} is gone`,
          )
          return Option.none<Wait>()
        }

        const delivered = yield* delivery.deliver(wait)
        if (delivered) return Option.none<Wait>()

        const now = yield* Clock.currentTimeMillis
        const retry = Store.nextAttempt(wait, now)
        if (retry === undefined) {
          yield* Effect.logError(
            `opencode-schedule: giving up on ${wait.id} after ${wait.attempts} attempts`,
          )
          return Option.none<Wait>()
        }

        yield* Effect.logWarning(
          `opencode-schedule: delivery of ${wait.id} failed, re-arming attempt ${retry.attempts}`,
        )
        yield* store.update(retry).pipe(Effect.catch(logStoreFailure("could not re-arm wait")))
        return Option.some(retry)
      })

    /**
     * Sleeps until a wait is due, makes sure its record still says so, and
     * fires it. A record that changed under the id is followed instead, and
     * a failed delivery keeps the same timer for the re-armed attempt.
     */
    const timer = (armedWait: Wait): Effect.Effect<void> =>
      Effect.gen(function* () {
        let wait = armedWait
        for (;;) {
          const now = yield* Clock.currentTimeMillis
          // Negative delays fire immediately, which is what we want for a wait
          // that matured while OpenCode was not running.
          if (wait.firesAt < now) {
            yield* Effect.logInfo(`opencode-schedule: ${wait.id} is overdue, firing now`)
          }
          yield* Effect.sleep(Duration.millis(Math.max(0, wait.firesAt - now)))

          // An unpersisted wait has no record; only this process knows about it.
          if (!wait.id.startsWith("mem-")) {
            const state = yield* current(wait.id)
            if (state.kind === "missing") {
              yield* Effect.logInfo(`opencode-schedule: ${wait.id} is no longer pending`)
              return
            }
            if (state.kind === "record" && !Store.equals(state.wait, wait)) {
              wait = state.wait
              yield* setArmed(wait)
              continue
            }
          }

          firing.add(wait.id)
          const retry = yield* fire(wait).pipe(
            Effect.tap((next) => (Option.isSome(next) ? setArmed(next.value) : Effect.void)),
            Effect.ensuring(Effect.sync(() => firing.delete(wait.id))),
          )
          if (Option.isSome(retry)) {
            wait = retry.value
            continue
          }

          // The id is free again as soon as the wait is claimed, so a later
          // wait may already sit under it. `arm` leaves a firing id alone,
          // so pick that wait up here rather than wait for the next `sync`.
          const next = wait.id.startsWith("mem-") ? undefined : yield* current(wait.id)
          if (next?.kind !== "record") return
          wait = next.wait
          yield* setArmed(wait)
        }
      })

    const arm = (wait: Wait): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (firing.has(wait.id)) return
        const armedWait = (yield* Ref.get(armed)).get(wait.id)
        if (armedWait !== undefined && Store.equals(armedWait, wait)) return
        yield* setArmed(wait)
        yield* FiberMap.run(fibers, wait.id, timer(wait).pipe(Effect.ensuring(forget(wait))))
      })

    const sync = Effect.gen(function* () {
      const waits = yield* load
      yield* Effect.forEach(waits, arm, { discard: true })
    })

    const owned = (sessionID: Session.ID) =>
      load.pipe(
        Effect.map((waits) => byFiringOrder(waits.filter((w) => w.sessionID === sessionID))),
      )

    const cancel = Effect.fn("Supervisor.cancel")(function* (sessionID: Session.ID, id: WaitID) {
      const waits = yield* load
      const wait = waits.find((candidate) => candidate.id === id)
      if (wait === undefined || wait.sessionID !== sessionID) return Option.none<Wait>()
      yield* FiberMap.remove(fibers, id)
      // Only report a cancellation when this call actually owned the wait: a
      // fire racing it may already have taken and delivered the record.
      const owned = yield* claim(wait)
      yield* forgetID(id)
      return owned ? Option.some(wait) : Option.none<Wait>()
    })

    return {
      schedule: Effect.fn("Supervisor.schedule")(function* (input: ScheduleInput) {
        const now = yield* Clock.currentTimeMillis
        const created = yield* store
          .create({
            sessionID: input.sessionID,
            prompt: input.prompt,
            duration: input.duration,
            createdAt: now,
            firesAt: now + Duration.toMillis(input.duration),
          })
          .pipe(
            Effect.catch((error) =>
              logStoreFailure("could not persist wait")(error).pipe(
                // Fall back to an unpersisted wait rather than losing it: it
                // still fires in this process, it just will not survive a
                // restart.
                Effect.as({
                  id: `mem-${now}`,
                  attempts: 0,
                  sessionID: input.sessionID,
                  prompt: input.prompt,
                  duration: input.duration,
                  createdAt: now,
                  firesAt: now + Duration.toMillis(input.duration),
                } satisfies Wait),
              ),
            ),
          )
        yield* arm(created)
        return created
      }),
      cancel,
      cancelAll: Effect.fn("Supervisor.cancelAll")(function* (sessionID: Session.ID) {
        const waits = yield* owned(sessionID)
        const cancelled: Array<Wait> = []
        for (const wait of waits) {
          const result = yield* cancel(sessionID, wait.id)
          if (Option.isSome(result)) cancelled.push(result.value)
        }
        return cancelled
      }),
      list: owned,
      listAll: load.pipe(Effect.map(byFiringOrder)),
      sync,
    }
  })
