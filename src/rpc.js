import { Rpc } from "@opencode/plugin"

const string = { type: "string" }
const object = { type: "object", additionalProperties: true }
const request = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

export const Workflow = Rpc.define({
  id: "workflow",
  methods: {
    list: {
      input: request({ sessionID: string, activeOnly: { type: "boolean" } }, ["sessionID"]),
      output: request({ runs: { type: "array", items: object }, workflows: { type: "array", items: string } }),
    },
    get: { input: request({ sessionID: string, runId: string }), output: object },
    save: { input: request({ sessionID: string, runId: string }), output: request({ path: string }) },
    remove: { input: request({ sessionID: string, runId: string }), output: request({}) },
    pause: { input: request({ sessionID: string, runId: string }), output: request({}) },
    resume: { input: request({ sessionID: string, runId: string }), output: request({}) },
    stop: { input: request({ sessionID: string, runId: string }), output: request({}) },
  },
  events: { updated: { schema: request({ sessionID: string, runId: string }) } },
})
