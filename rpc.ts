import { defineRpc } from "./define.ts"

const budgetValue = { anyOf: [{ type: "string" }, { type: "number" }] } as const

// One snapshot covers both settings so every location can render the cap, the
// budget choice, and the tokens that budget actually resolves to right now.
const settingsSchema = {
  type: "object",
  properties: { limit: { type: "number", minimum: 0 }, budget: budgetValue, output: { type: "number", minimum: 0 } },
  required: ["limit", "output"],
  additionalProperties: false,
} as const

const budgetSchema = {
  type: "object",
  properties: { budget: budgetValue, output: { type: "number", minimum: 0 } },
  required: ["output"],
  additionalProperties: false,
} as const

// Declared explicitly (rather than omitted) because the RPC layer expects an
// input schema object for every method, including argument-less ones.
const noInput = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

/**
 * Shared contract between the server plugin (index.ts) and the terminal plugin
 * (tui.ts). `limit` is the global max context cap in tokens; 0 means "no cap"
 * (every model keeps its configured limit). `budget` is the user's own output
 * budget, stored exactly as typed (`"25%"` or `32000`); when absent the plugin
 * option or the default quarter share applies. `output` is the resolved token
 * count for the current cap, so the UI can show the effective value.
 */
export const CtxLimit = defineRpc({
  id: "ctx-limit",
  methods: {
    get: { input: noInput, output: settingsSchema },
    set: {
      input: {
        type: "object",
        properties: { limit: { type: "number", minimum: 4096 } },
        required: ["limit"],
        additionalProperties: false,
      },
      output: settingsSchema,
    },
    clear: { input: noInput, output: settingsSchema },
    getBudget: { input: noInput, output: budgetSchema },
    setBudget: {
      input: {
        type: "object",
        properties: { budget: budgetValue },
        required: ["budget"],
        additionalProperties: false,
      },
      output: budgetSchema,
    },
    clearBudget: { input: noInput, output: budgetSchema },
  },
  events: {
    changed: { schema: settingsSchema },
  },
})
