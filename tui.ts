import { defineTuiPlugin } from "./define.ts"
import { describeError, describeLimitError, parseOutputBudget, sameDirectory } from "./logic.ts"
import { CtxLimit } from "./rpc.ts"

const MIN_LIMIT = 4096
const PRESETS = [64_000, 100_000, 128_000, 160_000, 200_000, 256_000]
const BUDGET_PRESETS = ["10%", "25%", "50%"]

function format(tokens: number) {
  if (tokens <= 0) return "no limit"
  if (tokens % 1000 === 0) return `${tokens / 1000}k tokens`
  return `${tokens.toLocaleString("en-US")} tokens`
}

function parse(text: string | undefined) {
  if (!text) return undefined
  const cleaned = text.trim().toLowerCase().replace(/[\s,_]|tokens?$/g, "")
  const match = cleaned.match(/^(\d+(?:\.\d+)?)(k|m)?$/)
  if (!match) return undefined
  let tokens = Number(match[1])
  if (match[2] === "k") tokens *= 1_000
  if (match[2] === "m") tokens *= 1_000_000
  const limit = Math.floor(tokens)
  if (!Number.isFinite(limit) || limit < MIN_LIMIT) return undefined
  return limit
}

/** Show a stored budget choice in the picker's own units. */
function formatBudget(value: string | number | undefined) {
  if (value === undefined) return "the default share"
  if (typeof value === "number") return format(value)
  // Percentages stay as typed so they match the presets; token counts render alike.
  const tokens = /%|percent/i.test(value) ? undefined : parseOutputBudget(value, 0)
  return tokens === undefined ? value : format(tokens)
}

type Budget = { budget?: string | number; output: number }
type Snapshot = { limit: number } & Budget

export default defineTuiPlugin({
  id: "ctx-limit.tui",
  async setup(context) {
    // Every RPC call must name the location this plugin instance runs in.
    // Without it the client falls back to the server's working directory,
    // which is usually a different location than the one the TUI is in, so
    // the server part looks unregistered (`rpc.unavailable`).
    const location = context.location ?? context.data.location.default()
    const options = { location }

    const rpc = context.client.rpc(CtxLimit) as unknown as {
      get(input: Record<string, never>, options?: { location: typeof location }): Promise<Snapshot>
      set(input: { limit: number }, options?: { location: typeof location }): Promise<Snapshot>
      clear(input: Record<string, never>, options?: { location: typeof location }): Promise<Snapshot>
      getBudget(input: Record<string, never>, options?: { location: typeof location }): Promise<Budget>
      setBudget(input: { budget: string | number }, options?: { location: typeof location }): Promise<Budget>
      clearBudget(input: Record<string, never>, options?: { location: typeof location }): Promise<Budget>
      events: { on(name: "changed", listener: (event: { data: Snapshot }) => void): () => void }
    }

    const [state, update] = context.storage.memory("ctx-limit", {
      initial: { limit: 0, output: 0 } as Snapshot,
    })

    const apply = (next: Snapshot) => {
      update((draft) => {
        draft.limit = Number(next?.limit ?? 0) || 0
        draft.output = Number(next?.output ?? 0) || 0
        draft.budget = next?.budget
      })
    }

    const sync = async () => {
      try {
        apply(await rpc.get({}, options))
      } catch (error) {
        console.error("ctx-limit: could not read the current settings", describeError(error, "unknown error"), error)
      }
    }

    void sync()

    const unsubscribe = rpc.events.on("changed", (event) => {
      // Events are broadcast to every location on the server; applying
      // another project's settings would show the wrong numbers here.
      const from = (event as { location?: { directory?: string } } | undefined)?.location?.directory
      if (from && !sameDirectory(from, location.directory)) return
      apply(event?.data)
    })

    const setLimit = async (limit: number) => {
      try {
        const result = limit > 0 ? await rpc.set({ limit }, options) : await rpc.clear({}, options)
        apply(result)
        const output = Number(result?.output ?? 0) || 0
        context.ui.toast.show({
          title: "Global context limit",
          message:
            Number(result?.limit ?? 0) > 0
              ? `Models capped at ${format(result.limit)}${output > 0 ? `, output budget ${format(output)}` : ""}. Requests already in flight keep their old budget.`
              : "Cap removed. Models use their configured context windows again.",
          variant: "success",
        })
      } catch (error) {
        console.error("ctx-limit: could not update the cap", describeError(error, "unknown error"), error)
        context.ui.toast.show({
          title: "Global context limit",
          message: describeLimitError(error),
          variant: "error",
        })
      }
    }

    const setBudget = async (value?: string | number) => {
      // Validation is parseOutputBudget's job, shared with the server and the
      // request hook; the TUI only supplies the raw text.
      if (value !== undefined && parseOutputBudget(value, state.limit) === undefined) {
        context.ui.toast.show({
          title: "Output budget",
          message: 'Enter a percentage like 25% or a token count like 32000.',
          variant: "error",
        })
        return
      }
      try {
        const result =
          value === undefined ? await rpc.clearBudget({}, options) : await rpc.setBudget({ budget: value }, options)
        apply({ limit: state.limit, budget: result?.budget, output: Number(result?.output ?? 0) || 0 })
        const output = Number(result?.output ?? 0) || 0
        context.ui.toast.show({
          title: "Output budget",
          message:
            value === undefined
              ? "Output budget cleared. The config file's output_budget, or the default quarter share, applies."
              : `Output budget set to ${formatBudget(value)}${output > 0 ? ` — ${format(output)} at the current cap` : ""}.`,
          variant: "success",
        })
      } catch (error) {
        console.error("ctx-limit: could not update the output budget", describeError(error, "unknown error"), error)
        context.ui.toast.show({
          title: "Output budget",
          message: describeLimitError(error, "output budget"),
          variant: "error",
        })
      }
    }

    const pickLimit = async () => {
      const current = state.limit
      const choice = await context.ui.dialog.select({
        title: `Global max context${current > 0 ? ` (now ${format(current)})` : ""}${
          state.output > 0 ? ` · output ${format(state.output)}` : ""
        }`,
        current: current > 0 ? String(current) : "none",
        options: [
          ...PRESETS.map((tokens) => ({
            title: format(tokens),
            value: String(tokens),
            description: tokens === current ? "current" : undefined,
          })),
          { title: "Custom…", value: "custom", category: "Advanced" },
          { title: "No limit", value: "none", category: "Advanced" },
        ],
      })
      if (!choice) return
      if (choice === "none") return setLimit(0)
      if (choice !== "custom") return setLimit(Number(choice))

      const typed = await context.ui.dialog.prompt({
        title: "Max context tokens",
        placeholder: "128000 or 128k",
      })
      if (!typed) return
      const limit = parse(typed)
      if (!limit) {
        context.ui.toast.show({
          title: "Global context limit",
          message: `Enter a token count of at least ${MIN_LIMIT} (for example 128k).`,
          variant: "error",
        })
        return
      }
      return setLimit(limit)
    }

    const pickBudget = async () => {
      let current: Snapshot = state
      try {
        const fresh = await rpc.getBudget({}, options)
        current = { limit: state.limit, budget: fresh?.budget, output: Number(fresh?.output ?? 0) || 0 }
        apply(current)
      } catch (error) {
        // Keep the last known numbers; changing the budget still works.
        console.error("ctx-limit: could not read the current output budget", describeError(error, "unknown error"), error)
      }
      const stored = current.budget
      const picked = stored === undefined ? undefined : String(stored)
      // An absolute budget (32000) or an off-preset share (30%) has no option
      // value of its own, so it rides on `custom` to show up as selected.
      const custom = picked !== undefined && !BUDGET_PRESETS.includes(picked)
      const choice = await context.ui.dialog.select({
        title: `Output budget${current.output > 0 ? ` (now ${format(current.output)})` : ""}`,
        current: stored === undefined ? "default" : custom ? "custom" : picked,
        options: [
          ...BUDGET_PRESETS.map((value) => ({ title: value, value })),
          {
            title: custom ? formatBudget(stored) : "Custom…",
            value: "custom",
            description: custom ? "current" : undefined,
            category: "Advanced",
          },
          { title: "Clear (use config or default)", value: "default", category: "Advanced" },
        ],
      })
      if (!choice) return
      if (choice === "default") return setBudget()
      if (choice !== "custom") return setBudget(choice)

      const typed = await context.ui.dialog.prompt({
        title: "Output budget",
        placeholder: "25% or 32000",
      })
      if (!typed) return
      return setBudget(typed)
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "ctx-limit.set",
          title: "Set global max context",
          group: "Context",
          palette: true,
          slash: { name: "ctxmax", arguments: true },
          enabled: () => true,
          suggested: true,
          run: async (input) => {
            const direct = parse(input)
            if (direct) return setLimit(direct)
            return pickLimit()
          },
        },
        {
          id: "ctx-limit.clear",
          title: "Clear global max context",
          group: "Context",
          palette: true,
          enabled: () => state.limit > 0,
          run: () => setLimit(0),
        },
        {
          id: "ctx-limit.budget.set",
          title: "Set output budget",
          group: "Context",
          palette: true,
          slash: { name: "ctxbudget", arguments: true },
          enabled: () => true,
          suggested: true,
          run: async (input) => {
            const typed = input?.trim()
            if (typed) return setBudget(typed)
            return pickBudget()
          },
        },
        {
          id: "ctx-limit.budget.clear",
          title: "Clear output budget",
          group: "Context",
          palette: true,
          enabled: () => state.budget !== undefined,
          run: () => setBudget(),
        },
      ],
    }))

    return () => unsubscribe()
  },
})
