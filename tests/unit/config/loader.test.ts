import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadConfig, roleKeyDeprecatedWarning } from "../../../src/config/loader.js"

const EXAMPLE = new URL("../../../config/dev-main.example.json", import.meta.url).pathname
const dirs: string[] = []

function writeConfig(overrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "aibr-loader-"))
  dirs.push(dir)
  const base = JSON.parse(readFileSync(EXAMPLE, "utf8")) as Record<string, unknown>
  delete base.terminal
  delete base.role
  delete base.accept_jobs
  const path = join(dir, "config.json")
  writeFileSync(path, JSON.stringify({ ...base, ...overrides }))
  return path
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("loadConfig — terminal key cleanup (3.3.0)", () => {
  it("still loads a profile with a legacy terminal key and emits no warning", async () => {
    for (const terminal of [{ backend: "herdr" }, { backend: "tmux" }]) {
      const warnings: string[] = []
      const config = await loadConfig(writeConfig({ terminal }), (m) => warnings.push(m))
      expect("terminal" in config).toBe(false)
      expect(warnings).toEqual([])
    }
  })
})

describe("loadConfig — accept_jobs and deprecated role mapping (3.3.0)", () => {
  it("defaults accept_jobs to true with no warning when neither role nor accept_jobs is set", async () => {
    const warnings: string[] = []
    const config = await loadConfig(writeConfig(), (m) => warnings.push(m))
    expect(config.accept_jobs).toBe(true)
    expect(warnings).toEqual([])
  })

  it("emits no warning when only accept_jobs is set", async () => {
    const warnings: string[] = []
    const config = await loadConfig(writeConfig({ accept_jobs: false, bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" } }), (m) => warnings.push(m))
    expect(config.accept_jobs).toBe(false)
    expect(warnings).toEqual([])
  })

  it.each([
    { role: "worker", expectedAcceptJobs: true },
    { role: "both", expectedAcceptJobs: true },
    { role: "orchestrator", expectedAcceptJobs: false },
  ])("maps role '$role' to accept_jobs=$expectedAcceptJobs with exactly one warning", async ({ role, expectedAcceptJobs }) => {
    const warnings: string[] = []
    const config = await loadConfig(
      writeConfig({
        role,
        bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" },
      }),
      (m) => warnings.push(m),
    )
    expect(config.accept_jobs).toBe(expectedAcceptJobs)
    expect(warnings).toEqual([roleKeyDeprecatedWarning(role, expectedAcceptJobs)])
  })

  it("prefers explicit accept_jobs over role and still warns once on role", async () => {
    const warnings: string[] = []
    const config = await loadConfig(
      writeConfig({
        role: "orchestrator",
        accept_jobs: true,
        bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" },
      }),
      (m) => warnings.push(m),
    )
    expect(config.accept_jobs).toBe(true)
    expect(warnings).toEqual([roleKeyDeprecatedWarning("orchestrator", true)])
  })
})
