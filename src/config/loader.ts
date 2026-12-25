import { readFile } from "node:fs/promises"
import { bridgeConfigSchema, resolveAcceptJobs } from "./schemas.js"
import type { BridgeConfig } from "./types.js"

export function roleKeyDeprecatedWarning(role: string, acceptJobs: boolean): string {
  return `warning: "role" ("${role}") is deprecated and will be removed in 4.0.0; replace it with "accept_jobs": ${acceptJobs}.\n`
}

export async function loadConfig(
  path: string,
  warn: (message: string) => void = (message) => {
    process.stderr.write(message)
  },
): Promise<BridgeConfig> {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"))
  const config = bridgeConfigSchema.parse(raw)
  const acceptJobs = resolveAcceptJobs(config)
  if (typeof raw === "object" && raw !== null && "role" in raw && typeof raw.role === "string") {
    warn(roleKeyDeprecatedWarning(raw.role, acceptJobs))
  }
  return { ...config, accept_jobs: acceptJobs }
}
