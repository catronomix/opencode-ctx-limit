import { definePlugin } from "./define.ts"
import {
  estimateTokens,
  inputBudget,
  outputBudget,
  parseOutputBudget,
  resolveOutputBudget,
  shrinkMessages,
  trimMessages,
  type Message,
} from "./logic.ts"
import { CtxLimit } from "./rpc.ts"

const STORAGE_KEY = "ctx-limit"
const MIN_LIMIT = 4096

// `budget` is the raw value the user picked in the TUI (`"25%"`, `32000`), so
// percent and absolute choices survive a restart and are re-resolved against
// the live cap on every request.
type Settings = { limit: number; budget?: string | number }

type Snapshot = Settings & { output: number }

function sanitize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  const limit = Math.floor(value)
  return limit >= MIN_LIMIT ? limit : 0
}

function sanitizeBudget(value: unknown): string | number | undefined {
  return parseOutputBudget(value, 0) === undefined ? undefined : (value as string | number)
}

export default definePlugin({
  id: "ctx-limit",
  async setup(ctx) {
    const stored = (await ctx.storage.get(STORAGE_KEY)) as Partial<Settings> | undefined
    const settings: Settings = { limit: sanitize(stored?.limit), budget: sanitizeBudget(stored?.budget) }

    // Optional `output_budget` plugin option: a percentage of the cap or an
    // absolute token count. A value saved from the TUI takes precedence; this
    // is the default when nothing is stored. It is resolved against the live
    // cap on every request, so a percentage follows cap changes. Warn once and
    // keep the default share when the value cannot be understood.
    const configuredBudget = ctx.options?.output_budget
    if (configuredBudget !== undefined && parseOutputBudget(configuredBudget, 0) === undefined) {
      console.error(
        `ctx-limit: ignoring output_budget ${JSON.stringify(configuredBudget)}; expected a percentage like "25%" or a token count like 32000`,
      )
    }

    // Caps models that do not pin `limit` in config: they keep their own
    // context window, but never above the global cap. Config-pinned models
    // ignore this (their `limit` wins over transforms), so the request hook
    // below is what actually enforces the cap for every model.
    await ctx.model.transform((editor) => {
      const cap = settings.limit
      if (!cap) return
      for (const model of editor.list()) {
        const limit = (model as { limit?: { context?: number; output?: number } }).limit
        if (!limit) continue
        const context = typeof limit.context === "number" ? limit.context : 0
        const output = typeof limit.output === "number" ? limit.output : 0
        if (context <= cap && output <= cap) continue
        editor.update(model.providerID, model.id, (draft) => {
          const target = (draft as { limit?: { context?: number; output?: number } }).limit
          if (!target) return
          if (typeof target.context === "number" && target.context > cap) target.context = cap
          if (typeof target.output === "number" && target.output > cap) target.output = cap
        })
      }
    })

    const trimmedSessions = new Set<string>()
    const MAX_TRACKED_SESSIONS = 64

    // Request-time enforcement: the cap is applied to the exact payload about
    // to be sent, so it works whatever `limit` the model config declares. Reads
    // `settings.limit` live, so a new cap applies from the next request on.
    // Everything is computed before the event is touched, and any failure leaves
    // the payload exactly as OpenCode built it: a bug here must never block a
    // request.
    await ctx.session.hook("context", (event) => {
      const cap = settings.limit
      if (!cap) return
      try {
        const configured = typeof event.options.maxTokens === "number" ? event.options.maxTokens : undefined
        const output = outputBudget(cap, resolveOutputBudget(settings.budget, configuredBudget), configured)
        const incoming = event.messages
        if (!Array.isArray(incoming)) {
          event.options.maxTokens = output
          return
        }
        const budget = inputBudget(cap, output, estimateTokens(event.system))

        // Shrink before cutting: elide the cheapest context first, escalating
        // one level at a time and stopping as soon as the payload fits.
        let working = incoming as Message[]
        let elided = 0
        if (estimateTokens(working) > budget) {
          for (const level of [1, 2, 3] as const) {
            const shrunk = shrinkMessages(working, level)
            if (!shrunk.elided) continue
            working = shrunk.messages
            elided += shrunk.elided
            if (estimateTokens(working) <= budget) break
          }
        }

        const { messages, dropped } = trimMessages(working, budget)

        event.options.maxTokens = output
        if (!dropped && !elided) return

        event.messages = messages as typeof event.messages
        if (trimmedSessions.has(event.sessionID)) return
        trimmedSessions.add(event.sessionID)
        if (trimmedSessions.size > MAX_TRACKED_SESSIONS) {
          const oldest = trimmedSessions.values().next().value
          if (oldest !== undefined) trimmedSessions.delete(oldest)
        }
        const parts = [
          elided ? `elided ${elided} message(s) of tool output` : undefined,
          dropped ? `dropped ${dropped} old message(s)` : undefined,
        ].filter(Boolean)
        console.error(`ctx-limit: ${parts.join(", ")} to fit the ${cap} token cap (output ${output})`)
      } catch (error) {
        console.error("ctx-limit: could not apply the cap, sending the request unchanged", error)
      }
    })

    if (!ctx.rpc) {
      console.error("ctx-limit: ctx.rpc unavailable, menu control disabled")
      return
    }

    let registration: { events: { emit: (name: "changed", data: Snapshot) => Promise<unknown> } } | undefined

    // What the menu should show: the stored cap and budget choice, plus the
    // token budget that choice resolves to at the current cap (0 without a cap).
    const snapshot = (): Snapshot => {
      const { budget } = settings
      const output = settings.limit ? outputBudget(settings.limit, resolveOutputBudget(budget, configuredBudget)) : 0
      return { limit: settings.limit, output, ...(budget === undefined ? {} : { budget }) }
    }

    const budgetSnapshot = () => {
      const { budget, output } = snapshot()
      return budget === undefined ? { output } : { budget, output }
    }

    const commit = async (patch: Partial<Settings>) => {
      if (patch.limit !== undefined) settings.limit = patch.limit
      if ("budget" in patch) {
        if (patch.budget === undefined) delete settings.budget
        else settings.budget = patch.budget
      }
      await ctx.storage.set(STORAGE_KEY, settings)
      // The cap is saved and enforced from the next request on, so a failing
      // reload or broadcast must not make the menu report the change as lost.
      if (patch.limit !== undefined) {
        try {
          // Rebuild the model registry so transform-based caps are up to date.
          await ctx.model.reload()
        } catch (error) {
          console.error("ctx-limit: could not reload the model registry", error)
        }
      }
      try {
        await registration?.events.emit("changed", snapshot())
      } catch (error) {
        console.error("ctx-limit: could not broadcast the new settings", error)
      }
      return snapshot()
    }

    // One plugin instance exists per location; keep them in step so the menu
    // setting is global rather than per-directory.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type !== "rpc.ctx-limit.changed") continue
          const payload = (event as { data?: Partial<Snapshot> }).data
          const limit = sanitize(payload ? payload.limit : (event as { limit?: unknown }).limit)
          if (limit !== settings.limit) settings.limit = limit
          const budget = sanitizeBudget(payload?.budget)
          if (budget === undefined) delete settings.budget
          else settings.budget = budget
        }
      } catch {
        // Aborted on teardown, or no event stream is available.
      }
    })()

    registration = await ctx.rpc.register(CtxLimit, {
      get: async () => snapshot(),
      set: async (input) => {
        const { limit } = input as { limit: number }
        const next = sanitize(limit)
        if (!next) throw new Error(`context limit must be at least ${MIN_LIMIT} tokens`)
        return commit({ limit: next })
      },
      clear: () => commit({ limit: 0 }),
      getBudget: async () => budgetSnapshot(),
      setBudget: async (input) => {
        const { budget } = input as { budget: string | number }
        if (parseOutputBudget(budget, 0) === undefined) {
          throw new Error('output budget must be a percentage like "25%" or a token count like 32000')
        }
        await commit({ budget })
        return budgetSnapshot()
      },
      clearBudget: async () => {
        await commit({ budget: undefined })
        return budgetSnapshot()
      },
    })

    return () => controller.abort()
  },
})
