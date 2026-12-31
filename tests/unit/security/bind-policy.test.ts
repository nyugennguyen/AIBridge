import { describe, expect, it } from "vitest"
import { assertOrchestratorBindSafe, isTailscaleOrLoopbackHost, OrchestratorBindError } from "../../../src/security/bind-policy.js"

describe("isTailscaleOrLoopbackHost", () => {
  it.each([
    "127.0.0.1",
    "127.42.0.9",
    "::1",
    "[::1]",
    "localhost",
    "LOCALHOST",
    "100.64.0.1",
    "100.127.255.254",
    "fd7a:115c:a1e0::1",
    "[FD7A:115C:A1E0::abcd]",
  ])("allows %s", (host) => {
    expect(isTailscaleOrLoopbackHost(host)).toBe(true)
  })

  it.each([
    "",
    "0.0.0.0",
    "::",
    "192.168.1.5",
    "10.0.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "8.8.8.8",
    "example.com",
    "127.0.0.999",
  ])("rejects %s", (host) => {
    expect(isTailscaleOrLoopbackHost(host)).toBe(false)
  })
})

describe("assertOrchestratorBindSafe", () => {
  const baseBridge = { port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" as const }

  it("allows accept_jobs: false on loopback or Tailscale", () => {
    expect(() => assertOrchestratorBindSafe({ accept_jobs: false, role: "worker", bridge: { ...baseBridge, host: "127.0.0.1" } })).not.toThrow()
    expect(() => assertOrchestratorBindSafe({ accept_jobs: false, role: "worker", bridge: { ...baseBridge, host: "100.64.0.7" } })).not.toThrow()
  })

  it("refuses accept_jobs: false and legacy role: orchestrator on wildcard/LAN/public hosts", () => {
    expect(() => assertOrchestratorBindSafe({ accept_jobs: false, role: "worker", bridge: { ...baseBridge, host: "0.0.0.0" } })).toThrow(OrchestratorBindError)
    expect(() => assertOrchestratorBindSafe({ role: "orchestrator", bridge: { ...baseBridge, host: "192.168.1.10" } })).toThrow(OrchestratorBindError)
  })

  it("leaves accept_jobs: true nodes unchanged", () => {
    expect(() => assertOrchestratorBindSafe({ accept_jobs: true, role: "worker", bridge: { ...baseBridge, host: "0.0.0.0" } })).not.toThrow()
  })
})
