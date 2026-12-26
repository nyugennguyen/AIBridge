import { resolveAcceptJobs } from "../config/schemas.js"
import type { BridgeConfig } from "../config/types.js"

/**
 * Returns true when `host` is a loopback address (`localhost`, `127.0.0.0/8`,
 * `::1`) or a Tailscale address (`100.64.0.0/10` CGNAT, `fd7a:115c:a1e0::/48`).
 * Used to keep `accept_jobs: false` bridges off LAN/public/wildcard interfaces.
 */
export function isTailscaleOrLoopbackHost(host: string): boolean {
  let normalized = host.trim().toLowerCase()
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1)
  }
  if (normalized === "" || normalized === "0.0.0.0" || normalized === "::") return false
  if (normalized === "localhost" || normalized === "::1") return true
  if (normalized.startsWith("fd7a:115c:a1e0:")) return true

  const parts = normalized.split(".")
  if (parts.length !== 4) return false
  const octets = parts.map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : -1))
  if (octets.some((n) => n < 0 || n > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  if (a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

export class OrchestratorBindError extends Error {
  readonly code = "orchestrator_unsafe_bind"
  constructor(message: string) {
    super(message)
    this.name = "OrchestratorBindError"
  }
}

/**
 * Refuse to start an `accept_jobs: false` (or legacy `role: "orchestrator"`)
 * bridge outside Tailscale CGNAT or loopback (3.3.0, ADR 0015).
 */
export function assertOrchestratorBindSafe(
  config: Pick<BridgeConfig, "accept_jobs" | "role" | "bridge">,
): void {
  if (resolveAcceptJobs(config)) return
  if (!isTailscaleOrLoopbackHost(config.bridge.host)) {
    throw new OrchestratorBindError(
      `Refusing to bind accept_jobs: false bridge to "${config.bridge.host}": ` +
        `bind to a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48) or loopback (127.0.0.1 / ::1).`,
    )
  }
}
