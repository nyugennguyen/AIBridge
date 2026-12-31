import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import Ajv2020Module from "ajv/dist/2020.js"
import { describe, expect, it } from "vitest"
import { jobStatusEventSchema } from "../../src/config/schemas.js"

const Ajv2020 = Ajv2020Module.default

const SCHEMA_PATH = fileURLToPath(new URL("../../contracts/v1/job-status-event.schema.json", import.meta.url))

function validBase(overrides: Record<string, unknown> = {}) {
  return {
    job_id: "job_123",
    seq: 1,
    kind: "status_changed",
    source_agent_id: "worker-a",
    target_agent_id: "dev-main",
    status: "running",
    occurred_at: "2026-12-25T12:00:00.000Z",
    ...overrides,
  }
}

describe("job-status-event contract parity (ADR 0018, 3.3-E4-T1)", () => {
  it("compiles cleanly with Ajv Draft 2020-12 strict mode and accepts all four event kinds", async () => {
    const schemaJson = JSON.parse(await readFile(SCHEMA_PATH, "utf8")) as object
    const ajv = new Ajv2020({ strict: true, allErrors: true })
    const validate = ajv.compile(schemaJson)

    const samples = [
      validBase({ kind: "status_changed", status: "running", seq: 1 }),
      validBase({
        kind: "approval_requested",
        status: "awaiting_approval",
        seq: 2,
        approve_hint: "aibr approve job_123",
      }),
      validBase({
        kind: "result",
        status: "completed",
        seq: 3,
        summary: "All tests passed.",
      }),
      validBase({
        kind: "handoff",
        status: "completed",
        seq: 4,
        handoff: {
          summary: "Fixed null check and verified tests.",
          outcome: "completed",
          sha: "0123456789abcdef0123456789abcdef01234567",
          findings_count: 1,
          artifacts: [{ type: "log", path: "tests.log" }],
        },
      }),
    ]

    for (const sample of samples) {
      expect(jobStatusEventSchema.safeParse(sample).success).toBe(true)
      expect(validate(sample), JSON.stringify(validate.errors)).toBe(true)
    }
  })

  it("rejects unknown keys, invalid seq, traversal job_id, invalid kind, and invalid sha", async () => {
    const schemaJson = JSON.parse(await readFile(SCHEMA_PATH, "utf8")) as object
    const ajv = new Ajv2020({ strict: true, allErrors: true })
    const validate = ajv.compile(schemaJson)

    const unknownKey = validBase({ extra: true })
    expect(validate(unknownKey)).toBe(false)

    const badSamples = [
      validBase({ seq: 0 }),
      validBase({ job_id: "../escape" }),
      validBase({ kind: "bogus" }),
      validBase({
        kind: "handoff",
        status: "completed",
        handoff: { summary: "ok", outcome: "completed", sha: "not-a-sha" },
      }),
    ]

    for (const sample of badSamples) {
      expect(jobStatusEventSchema.safeParse(sample).success).toBe(false)
      expect(validate(sample)).toBe(false)
    }
  })
})
