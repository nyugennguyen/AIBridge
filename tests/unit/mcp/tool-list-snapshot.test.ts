import { describe, it, expect } from "vitest"
import { TOOL_DEFINITIONS } from "../../../src/mcp/bridge-tools.js"

describe("tool list snapshot and descriptions", () => {
  it("verifies exact 7 tool names", () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name)
    expect(names).toEqual([
      "bridge_peers",
      "bridge_dispatch",
      "bridge_status",
      "bridge_result",
      "bridge_await",
      "bridge_events",
      "bridge_cancel",
    ])
  })

  it("verifies none contain approve/reject/stop/pending", () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.name).not.toMatch(/approve|reject|stop|pending/i)
    }
  })

  it("verifies every description is 100% harness-neutral (no claude)", () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description).not.toMatch(/claude/i)
    }
  })

  it("verifies tool descriptions mention expected patterns", () => {
    const dispatch = TOOL_DEFINITIONS.find((t) => t.name === "bridge_dispatch")?.description || ""
    const result = TOOL_DEFINITIONS.find((t) => t.name === "bridge_result")?.description || ""
    const awaitTool = TOOL_DEFINITIONS.find((t) => t.name === "bridge_await")?.description || ""
    const events = TOOL_DEFINITIONS.find((t) => t.name === "bridge_events")?.description || ""

    expect(dispatch).toMatch(/wake notification/i)
    expect(dispatch).toMatch(/bridge_await/i)
    expect(result).toMatch(/wake notification|bridge_await/i)
    expect(awaitTool).toMatch(/fallback/i)
    expect(awaitTool).toMatch(/awaiting_approval/i)
    expect(events).toMatch(/wake notification|bridge_await/i)
  })

  it("verifies required input schema fields", () => {
    const dispatch = TOOL_DEFINITIONS.find((t) => t.name === "bridge_dispatch")
    const awaitTool = TOOL_DEFINITIONS.find((t) => t.name === "bridge_await")
    const events = TOOL_DEFINITIONS.find((t) => t.name === "bridge_events")

    expect((dispatch?.inputSchema as any).required).toEqual(["target", "capability", "project_dir", "prompt"])
    expect((awaitTool?.inputSchema as any).required).toEqual(["job_id", "target"])
    expect((events?.inputSchema as any).required).toEqual(["job_id", "target"])
  })
})
