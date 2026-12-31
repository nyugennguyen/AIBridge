import { describe, expect, it } from "vitest"
import { buildTestApp, testConfig, validTrigger } from "./fixtures.js"

describe("accept_jobs: false route behaviour (3.3-E1-T3)", () => {
  it("refuses POST /trigger with 409 node_not_accepting_jobs when accept_jobs is false", async () => {
    const base = testConfig()
    const { app, jobManager } = await buildTestApp({ config: { ...base, accept_jobs: false } })
    const res = await app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger(),
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: "node_not_accepting_jobs" })
    expect(await jobManager.listJobs()).toEqual([])
  })

  it("refuses POST /trigger with 409 node_not_accepting_jobs for legacy role: orchestrator", async () => {
    const base = testConfig()
    const { app, jobManager } = await buildTestApp({ config: { ...base, role: "orchestrator" } })
    const res = await app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger(),
    })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: "node_not_accepting_jobs" })
    expect(await jobManager.listJobs()).toEqual([])
  })

  it("still refuses unauthenticated POST /trigger with 401 before checking accept_jobs", async () => {
    const base = testConfig()
    const { app } = await buildTestApp({ config: { ...base, accept_jobs: false } })
    const res = await app.inject({
      method: "POST",
      url: "/trigger",
      payload: validTrigger(),
    })
    expect(res.statusCode).toBe(401)
  })

  it("still accepts POST /report with 202 when accept_jobs is false", async () => {
    const base = testConfig()
    const { app } = await buildTestApp({ config: { ...base, accept_jobs: false } })
    const res = await app.inject({
      method: "POST",
      url: "/report",
      headers: { authorization: "Bearer secret" },
      payload: {
        job_id: "job_1",
        source_agent_id: "dev-main",
        target_agent_id: "test-vps",
        status: "completed",
        summary: "done",
        findings: [],
        artifacts: [],
        started_at: "2026-12-25T10:00:00.000Z",
        completed_at: "2026-12-25T10:01:00.000Z",
      },
    })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ accepted: true })
  })
})
