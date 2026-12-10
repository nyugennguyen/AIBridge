import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const ROOT = new URL("../../../", import.meta.url).pathname
const SCRIPT = `${ROOT}scripts/install.sh`
const script = readFileSync(SCRIPT, "utf8")
const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as { version: string }

/** Source the script without running main, then run `body` (stubs go first). */
function sourced(body: string, env: Record<string, string> = {}) {
  return spawnSync("bash", ["-c", `source "${SCRIPT}"\n${body}`], {
    encoding: "utf8",
    env: { ...process.env, AIBRIDGE_INSTALL_NO_MAIN: "1", ...env },
    timeout: 15_000,
  })
}

describe("install.sh — /dev/tty prompts (C1)", () => {
  it("never reads from bare stdin", () => {
    const reads = script.split("\n").filter((l) => /\bread\s+-r\b/.test(l))
    expect(reads.length).toBeGreaterThan(0)
    for (const l of reads) expect(l).toContain("< /dev/tty")
  })

  it("the bun prompt goes through confirm so --yes applies", () => {
    expect(script).toContain('confirm "Install bun now?"')
    expect(script).not.toMatch(/printf "Install bun now/)
  })

  it("aborts with guidance when there is no tty and no --yes", () => {
    // detached => new session => no controlling terminal => /dev/tty unusable
    // `detached` is honoured by spawnSync at runtime but missing from its
    // typings, so the options are built first to skip the excess-property check.
    const options = {
      encoding: "utf8" as const,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"] as ("pipe")[],
      input: "",
      timeout: 15_000,
    }
    const r = spawnSync("bash", [SCRIPT], options)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("--yes")
    expect(r.stderr).toContain("download the script")
  })

  it("does not hang when piped through stdin (curl | bash style)", () => {
    const r = spawnSync("bash", [], {
      encoding: "utf8",
      input: script,
      env: { ...process.env, AIBRIDGE_INSTALL_NO_MAIN: "1" },
      timeout: 15_000,
    })
    expect(r.status).toBe(0)
    const help = spawnSync("bash", ["-s", "--", "--help"], { encoding: "utf8", input: script, timeout: 15_000 })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain("--role")
  })
})

describe("install.sh — role and runtime prereqs", () => {
  const stub = (present: string[]) =>
    `has_cmd() { case " ${present.join(" ")} " in *" $1 "*) return 0;; *) return 1;; esac; }\n`

  it("worker needs tailscale and opencode, not tmux (auto, nothing installed)", () => {
    const r = sourced(`${stub([])}ROLE=worker RUNTIME=auto; required_tools`)
    expect(r.stdout.trim()).toBe("tailscale opencode")
  })

  it("auto prefers opencode when both runtimes exist, claude when only it exists", () => {
    expect(sourced(`${stub(["opencode", "claude"])}ROLE=worker; required_tools`).stdout.trim()).toBe(
      "tailscale opencode",
    )
    expect(sourced(`${stub(["claude"])}ROLE=worker; required_tools`).stdout.trim()).toBe("tailscale claude")
  })

  it("--runtime forces the choice", () => {
    expect(sourced(`${stub(["opencode"])}ROLE=worker RUNTIME=claude; required_tools`).stdout.trim()).toBe(
      "tailscale claude",
    )
  })

  it("orchestrator accepts agy when claude is absent, else defaults to claude", () => {
    expect(sourced(`${stub([])}ROLE=orchestrator; required_tools`).stdout.trim()).toBe("tailscale claude")
    expect(sourced(`${stub(["agy"])}ROLE=orchestrator; required_tools`).stdout.trim()).toBe("tailscale agy")
    expect(sourced(`${stub(["opencode", "agy"])}ROLE=both; required_tools`).stdout.trim()).toBe("tailscale opencode agy")
  })

  it("both needs the worker runtime and claude, not tmux", () => {
    expect(sourced(`${stub([])}ROLE=both; required_tools`).stdout.trim()).toBe("tailscale opencode claude")
  })

  it("reports a missing runtime in the final summary with the install hint", () => {
    const r = sourced(`${stub(["tailscale", "tmux"])}ROLE=orchestrator; check_prereqs >/dev/null; print_summary`)
    expect(r.stdout).toContain("Still missing (role: orchestrator)")
    expect(r.stdout).toContain("claude")
    expect(r.stdout).toContain("claude.ai/install.sh")
    const w = sourced(`${stub(["tailscale", "tmux"])}ROLE=worker; check_prereqs >/dev/null; print_summary`)
    expect(w.stdout).toContain("bun install -g opencode-ai")
  })

  it("prints a one-line optional tmux note for worker/both when tmux is absent, and none otherwise", () => {
    const w = sourced(`${stub(["tailscale", "opencode"])}OS=macos ROLE=worker; check_prereqs`)
    expect(w.stdout).toContain("note: tmux not found (optional, only for 'aibr start --foreground'); install with: brew install tmux")
    expect(w.stdout).not.toContain("✗ tmux")
    expect(sourced(`${stub(["tailscale", "opencode", "claude"])}OS=ubuntu ROLE=both; check_prereqs`).stdout).toContain(
      "apt-get install -y tmux",
    )
    expect(sourced(`${stub(["tailscale", "opencode", "tmux"])}OS=macos ROLE=worker; check_prereqs`).stdout).not.toContain("note: tmux")
    expect(sourced(`${stub(["tailscale", "claude"])}OS=macos ROLE=orchestrator; check_prereqs`).stdout).not.toContain("tmux")
  })

  it("does not offer to install tmux", () => {
    expect(script).not.toContain("Install tmux?")
  })

  it("rejects bad --role / --runtime values", () => {
    expect(spawnSync("bash", [SCRIPT, "--role", "nope"], { encoding: "utf8" }).status).toBe(1)
    expect(spawnSync("bash", [SCRIPT, "--runtime", "nope"], { encoding: "utf8" }).status).toBe(1)
  })
})

describe("install.sh — tailscale install (H2)", () => {
  it("uses the official installer, not the bogus install-from-source", () => {
    expect(script).not.toContain("install-from-source")
    expect(script).toContain("https://tailscale.com/install.sh | sh")
    expect(script).toContain("sudo tailscale up")
  })
  it("actually calls install_missing_prereqs", () => {
    const calls = script.split("\n").filter((l) => /^\s+install_missing_prereqs\s*$/.test(l))
    expect(calls.length).toBe(1)
  })
})

describe("install.sh — version, router text, units", () => {
  it("--version equals package.json version", () => {
    const r = spawnSync("bash", [SCRIPT, "--version"], { encoding: "utf8" })
    expect(r.stdout.trim()).toBe(pkg.version)
  })

  it("prints nothing about the router by default", () => {
    const r = sourced(
      `bun() { :; }; aibr() { :; }; has_cmd() { return 0; }; YES=1; INGRESS=default
       install_aibridge; ROLE=worker; print_summary; print_next_steps`,
    )
    expect(r.status).toBe(0)
    expect(r.stdout.toLowerCase()).not.toContain("router")
    expect(r.stdout.toLowerCase()).not.toContain("ingress")
  })

  it("mentions the router only with --ingress router", () => {
    const r = sourced(
      `bun() { :; }; aibr() { :; }; has_cmd() { [ "$1" != aibr-router ]; }; YES=1; INGRESS=router
       install_aibridge`,
      { HOME: "/nonexistent-home" },
    )
    expect(r.stdout).toContain("aibr-router not found")
  })

  it("--with-units outside a checkout fails clearly (piped script)", () => {
    const r = spawnSync("bash", ["-s", "--", "--with-units", "--yes"], {
      encoding: "utf8",
      input: script,
      timeout: 15_000,
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("needs a repository checkout")
    expect(r.stderr).not.toContain("cannot stat")
  })
})

describe("install.sh — next steps and PATH", () => {
  it("worker next steps are init then doctor (the quickstart), with the full wizard as an aside", () => {
    const r = sourced(`ROLE=worker PROFILE=dev; print_next_steps`)
    expect(r.stdout).toContain("aibr init --profile dev --role worker")
    expect(r.stdout).toContain("aibr doctor --profile dev")
    expect(r.stdout).toContain("aibr setup --profile dev --advanced")
    expect(r.stdout).not.toContain("tmux")
  })
  it("supports --with-antigravity-plugin and --without-antigravity-plugin", () => {
    const on = sourced(
      `has_cmd() { return 0; }; aibr() { echo "RAN:aibr $*"; }; YES=1; WITH_ANTIGRAVITY_PLUGIN=1; maybe_install_antigravity_plugin`,
    )
    expect(on.status).toBe(0)
    expect(on.stdout).toContain("RAN:aibr plugin install antigravity")

    const off = sourced(
      `has_cmd() { return 0; }; aibr() { echo "RAN:aibr $*"; }; YES=1; WITH_ANTIGRAVITY_PLUGIN=0; maybe_install_antigravity_plugin`,
    )
    expect(off.status).toBe(0)
    expect(off.stdout).not.toContain("RAN:aibr")
  })

  it("orchestrator next steps mention init and both Claude Code and Antigravity plugins, not start", () => {
    const r = sourced(`ROLE=orchestrator; print_next_steps`)
    expect(r.stdout).toContain("aibr init --profile <name> --role orchestrator")
    expect(r.stdout).toContain("Claude Code plugin")
    expect(r.stdout).toContain("Antigravity plugin")
    expect(r.stdout).not.toContain("aibr start")
  })

  it("appends the PATH export to the shell rc idempotently", () => {
    const home = `${ROOT}node_modules/.cache/installer-home-${process.pid}`
    const body = `mkdir -p "${home}"; has_cmd() { return 1; }; bun_bin_dir() { echo /opt/bunbin; }
       YES=1; SHELL=/bin/zsh; ensure_aibr_on_path; ensure_aibr_on_path
       grep -c 'export PATH="/opt/bunbin:' "${home}/.zshrc"; rm -rf "${home}"`
    const r = sourced(body, { HOME: home })
    expect(r.stdout.trim().split("\n").pop()).toBe("1")
  })

  it("tells the caller to reload PATH when aibr only became reachable inside the installer", () => {
    const bin = `${ROOT}node_modules/.cache/installer-bin-${process.pid}`
    const body = `mkdir -p "${bin}"; printf '#!/bin/sh\n' > "${bin}/aibr"; chmod +x "${bin}/aibr"
       SHELL=/bin/bash; export PATH="${bin}:$PATH"; print_path_reminder; rm -rf "${bin}"`
    // A PATH with no global aibr, so the result does not depend on the machine.
    const r = sourced(body, { PATH: "/usr/bin:/bin" })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("This terminal cannot run 'aibr' yet")
    expect(r.stdout).toContain("source")
    expect(r.stdout).toContain(`${bin}/aibr`)
  })

  it("says nothing about PATH when the caller's shell already finds aibr", () => {
    const bin = `${ROOT}node_modules/.cache/installer-bin2-${process.pid}`
    const setup = spawnSync("bash", ["-c", `mkdir -p "${bin}"; printf '#!/bin/sh\n' > "${bin}/aibr"; chmod +x "${bin}/aibr"`])
    expect(setup.status).toBe(0)
    const r = sourced(`print_path_reminder; rm -rf "${bin}"`, { PATH: `${bin}:${process.env.PATH ?? ""}` })
    expect(r.status).toBe(0)
    expect(r.stdout).not.toContain("cannot run 'aibr'")
  })

  it("prints the PATH reminder after offering aibr init", () => {
    expect(script).toMatch(/offer_setup\n\s*print_path_reminder\n\}/)
  })

  it("warns when treating a non-Debian Linux as Ubuntu", () => {
    expect(script).toContain("treating it as Ubuntu-compatible")
  })
})
