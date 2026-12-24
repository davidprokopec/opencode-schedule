import { errorMessage, parseWaitArguments } from "./utils"

export type CommandSession = { id: string; serverId: string }
type Response = { ok: boolean; json?: { output?: unknown }; error?: string }
type CommandSpec = {
  id: string
  title: string
  section: "session"
  hidden?: boolean
  slash?: { name: string; arguments: true }
  run: (input?: string) => unknown
}

export type WaitCommandHost = {
  current: () => CommandSession | undefined
  rpc: (method: string, input: Record<string, string>, serverId: string) => Promise<Response>
  open: (session: CommandSession) => void
  toast: (notice: { title: string; description?: string; variant?: "error" | "success" }) => void
  changed?: (session: CommandSession) => void
}

export function registerWaitCommands(
  add: (command: CommandSpec) => unknown,
  host: WaitCommandHost,
): void {
  const invoke = async (
    method: string,
    input: Record<string, string>,
    success: (output: unknown) => string,
  ): Promise<void> => {
    const session = host.current()
    if (!session) {
      host.toast({
        title: "No session open",
        description: "Open a session before managing scheduled prompts.",
      })
      return
    }
    try {
      const response = await host.rpc(method, { sessionID: session.id, ...input }, session.serverId)
      if (!response.ok) throw new Error(response.error || "Try again.")
      host.toast({ title: success(response.json?.output), variant: "success" })
      host.changed?.(session)
    } catch (cause) {
      host.toast({
        title: `Could not ${method === "schedule" ? "schedule prompt" : "cancel scheduled prompt"}`,
        description: errorMessage(cause, "Try again."),
        variant: "error",
      })
    }
  }
  const open = () => {
    const session = host.current()
    if (session) host.open(session)
    else
      host.toast({
        title: "No session open",
        description: "Open a session to view scheduled prompts.",
      })
  }
  const schedule = (raw = ""): void | Promise<void> => {
    const parsed = parseWaitArguments(raw)
    if (!parsed) {
      host.toast({
        title: "Add a delay and prompt",
        description: "Use /schedule <duration> <prompt>",
        variant: "error",
      })
      return
    }
    return invoke("schedule", parsed, () => "Prompt scheduled")
  }
  const cancel = (raw = ""): void | Promise<void> => {
    const id = raw.trim()
    if (!id) {
      host.toast({
        title: "Add an ID or all",
        description: "Use /schedule-cancel <id|all>",
        variant: "error",
      })
      return
    }
    return invoke(id === "all" ? "cancelAll" : "cancel", id === "all" ? {} : { id }, (output) =>
      id === "all"
        ? `${String(output ?? 0)} scheduled prompts cancelled.`
        : output
          ? "Scheduled prompt cancelled."
          : "No matching scheduled prompt in this session.",
    )
  }
  const addCommand = (
    id: string,
    name: string | undefined,
    title: string,
    run: (input?: string) => unknown,
    hidden = false,
  ) => {
    add({
      id,
      title,
      hidden,
      section: "session",
      ...(name ? { slash: { name, arguments: true } } : {}),
      run,
    })
  }
  addCommand("open", undefined, "Open Schedules", open)
  addCommand("list", "schedule-list", "Open scheduled prompts", open)
  addCommand("wait", "schedule", "Schedule a prompt", schedule)
  addCommand("cancel", "schedule-cancel", "Cancel a scheduled prompt", cancel)
  addCommand("legacy-wait", "wait", "Schedule a prompt (legacy)", schedule, true)
  addCommand("legacy-wait-list", "wait-list", "Open scheduled prompts (legacy)", open, true)
  addCommand(
    "legacy-wait-cancel",
    "wait-cancel",
    "Cancel a scheduled prompt (legacy)",
    cancel,
    true,
  )
}
