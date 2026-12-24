import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { registerWaitCommands } from "./commands"
import { createSessionScope, errorMessage, remaining, unwrapRpcOutput } from "./utils"

type WaitRow = {
  id: string
  sessionID: string
  prompt: string
  createdAt: number
  firesAt: number
  attempts: number
}
export default plugin.defineWindow((ctx) => {
  const sessionService = ctx.GetService("Sessions")
  const server = ctx.GetService("Server")
  const duration = ctx.CreateEditor("1h")
  const prompt = ctx.CreateEditor("")
  const signal = ctx.CreateSignal()
  let rows: readonly WaitRow[] = []
  let error = ""
  let busy = false
  let loading = false
  let now = Date.now()
  const scope = createSessionScope()
  let active: { id: string; serverId: string } | undefined
  let lastPoll = Date.now()
  task.spawn(async () => {
    while (!task.signal.aborted) {
      await task.wait(5)
      if (task.signal.aborted) return
      now = Date.now()
      signal.Fire()
      const expired = rows.some((row) => row.firesAt <= now)
      if (active && (expired || now - lastPoll >= 30_000)) {
        lastPoll = now
        void list(active.id, active.serverId)
      }
    }
  })

  const list = async (sessionId: string, serverId: string) => {
    const token = scope.capture()
    loading = true
    error = ""
    signal.Fire()
    try {
      const response = await server.RpcAsync<{ output: WaitRow[] }, { sessionID: string }>(
        "opencode-waits",
        "list",
        { sessionID: sessionId },
        { server: serverId },
      )
      if (!response.ok) throw new Error(response.error || "Could not load schedules.")
      if (
        !scope.isCurrent(`${serverId}\n${sessionId}`, token) ||
        active?.id !== sessionId ||
        active.serverId !== serverId
      )
        return
      rows = unwrapRpcOutput(response.json) ?? []
      now = Date.now()
    } catch (cause) {
      if (scope.isCurrent(`${serverId}\n${sessionId}`, token))
        error = errorMessage(cause, "Could not load schedules.")
    } finally {
      if (scope.isCurrent(`${serverId}\n${sessionId}`, token)) {
        loading = false
        signal.Fire()
      }
    }
  }
  const mutate = async (
    sessionId: string,
    serverId: string,
    method: "schedule" | "cancel" | "cancelAll",
    input: Record<string, string>,
  ) => {
    if (busy) return
    const token = scope.capture()
    if (
      !active ||
      active.id !== sessionId ||
      active.serverId !== serverId ||
      !scope.isCurrent(`${serverId}\n${sessionId}`, token)
    )
      return
    busy = true
    error = ""
    signal.Fire()
    try {
      const response = await server.RpcAsync(
        "opencode-waits",
        method,
        { sessionID: sessionId, ...input },
        { server: serverId },
      )
      if (!response.ok) throw new Error(response.error || "Could not update schedules.")
      if (
        scope.isCurrent(`${serverId}\n${sessionId}`, token) &&
        active?.id === sessionId &&
        active.serverId === serverId
      ) {
        if (method === "schedule" && prompt.Text() === input.prompt) prompt.SetText("")
        await list(sessionId, serverId)
      }
    } catch (cause) {
      if (scope.isCurrent(`${serverId}\n${sessionId}`, token))
        error = errorMessage(cause, "Could not update schedules.")
    } finally {
      if (scope.isCurrent(`${serverId}\n${sessionId}`, token)) {
        busy = false
        signal.Fire()
      }
    }
  }
  const open = (sessionId?: string) => {
    const target = sessionId ?? sessionService.Routed()?.id
    if (target) ctx.GetService("Layout").OpenPanel("main", { sessionId: target })
    else
      ctx.GetService("Toast").Show({
        title: "No session open",
        description: "Open a session to view scheduled prompts.",
      })
  }

  ctx.AddPanel({
    id: "main",
    title: "Schedules",
    description: "Prompts scheduled for later",
    icon: "clock",
    width: 390,
    fallback: true,
    mobile: { title: "Schedules", order: 45, kind: "menu", icon: "clock" },
    onFocus: (props) => {
      const session = sessionService.Get(props.sessionId)
      const next = session ? { id: props.sessionId, serverId: session.serverId } : undefined
      if (active && (!next || active.id !== next.id || active.serverId !== next.serverId))
        prompt.SetText("")
      active = next
      rows = []
      busy = false
      loading = Boolean(active)
      signal.Fire()
      if (!active) {
        scope.enter("panel-closed")
        return
      }
      scope.enter(`${active.serverId}\n${active.id}`)
      void list(active.id, active.serverId)
    },
    onClose: () => {
      scope.enter("panel-closed")
      active = undefined
      busy = false
      prompt.SetText("")
    },
    render: (view, props) => {
      if (!active || active.id !== props.sessionId)
        return ui.text("Loading schedules…", { color: "text-weak", role: "status" })
      const target = active
      return view.Memo(
        "schedules-panel",
        `${props.sessionId}:${signal.Version()}:${duration.Version()}:${prompt.Version()}`,
        () => {
          const controls: UiNode[] = [
            ui.text("Send after", { color: "text-strong", size: 12 }),
            ui.field({
              w: "full",
              editor: duration,
              placeholder: "e.g. 30m or 2h",
              label: "Delay",
            }),
            ui.text("Prompt", { color: "text-strong", size: 12 }),
            ui.field({
              w: "full",
              editor: prompt,
              placeholder: "What should happen later?",
              label: "Prompt",
              multiline: true,
            }),
            ui.button({
              text: "Schedule prompt",
              variant: "primary",
              disabled: busy || !duration.Text().trim() || !prompt.Text().trim(),
              onPress: () =>
                void mutate(target.id, target.serverId, "schedule", {
                  duration: duration.Text().trim(),
                  prompt: prompt.Text().trim(),
                }),
            }),
          ]
          if (error) controls.push(ui.text(error, { color: "status-danger", role: "alert" }))
          if (rows.length)
            controls.push(
              ui.text(`Upcoming (${rows.length})`, { color: "text-weak", size: 12, mt: 8 }),
            )
          else if (loading)
            controls.push(ui.text("Loading schedules…", { color: "text-weak", role: "status" }))
          else if (!error)
            controls.push(ui.text("No upcoming schedules", { color: "text-weak", size: 12, mt: 8 }))
          for (const row of rows) {
            controls.push(
              ui.frame(
                { key: row.id, fill: "surface-1", border: "border-weak", radius: 8, pad: 10 },
                [
                  ui.row({ align: "center", justify: "between" }, [
                    ui.text(remaining(row.firesAt, now), { color: "accent", weight: "semibold" }),
                    ui.button({
                      text: "Delete",
                      variant: "danger",
                      disabled: busy,
                      onPress: () =>
                        void mutate(target.id, target.serverId, "cancel", { id: row.id }),
                    }),
                  ]),
                  ui.text(row.prompt, { color: "text-base", wrap: true }),
                  ui.text(`#${row.id}`, { color: "text-weaker", size: 11 }),
                ],
              ),
            )
          }
          if (rows.length > 1)
            controls.push(
              ui.button({
                text: "Delete all schedules",
                variant: "danger",
                disabled: busy,
                onPress: () => void mutate(target.id, target.serverId, "cancelAll", {}),
              }),
            )
          return ui.col({ gap: 8, pad: 14, minW: 300, scrollY: true }, controls)
        },
      )
    },
  })

  registerWaitCommands((command) => ctx.AddCommand(command), {
    current: () => {
      const session = sessionService.Routed()
      return session ? { id: session.id, serverId: session.serverId } : undefined
    },
    rpc: async (method, input, serverId) => {
      const response = await server.RpcAsync("opencode-waits", method, input, { server: serverId })
      return response
    },
    open: (session) => open(session.id),
    toast: (notice) => ctx.GetService("Toast").Show(notice),
    changed: (session) => {
      signal.Fire()
      if (active?.id === session.id && active.serverId === session.serverId)
        void list(session.id, session.serverId)
    },
  })
})
