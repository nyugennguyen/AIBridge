import { describe, expect, it } from "vitest"
import { displayState, type DisplayStateInfo, type DisplayStateInput } from "../../../src/jobs/display-state.js"

describe("displayState (master plan §3.4)", () => {
  const cases: ReadonlyArray<{ label: string; input: DisplayStateInput; expected: DisplayStateInfo }> = [
    { label: "received", input: { status: "received" }, expected: { state: "working", osc7501: "state=working" } },
    { label: "accepted", input: { status: "accepted" }, expected: { state: "working", osc7501: "state=working" } },
    { label: "session_created", input: { status: "session_created" }, expected: { state: "working", osc7501: "state=working" } },
    { label: "running", input: { status: "running" }, expected: { state: "working", osc7501: "state=working" } },
    { label: "reporting", input: { status: "reporting" }, expected: { state: "working", osc7501: "state=working" } },
    {
      label: "blocked",
      input: { status: "blocked" },
      expected: { state: "working", message: "waiting on dependency", osc7501: "state=working" },
    },
    {
      label: "awaiting_approval",
      input: { status: "awaiting_approval" },
      expected: { state: "needs_input", kind: "approval", osc7501: "state=blocked:kind=permission" },
    },
    { label: "completed", input: { status: "completed" }, expected: { state: "done", osc7501: "state=done" } },
    {
      label: "failed (cancelled by requester)",
      input: { status: "failed", error: "cancelled by requester" },
      expected: { state: "stopped", osc7501: "state=error" },
    },
    {
      label: "failed (cancelled by operator)",
      input: { status: "failed", error: "cancelled by operator" },
      expected: { state: "stopped", osc7501: "state=error" },
    },
    {
      label: "failed (other error)",
      input: { status: "failed", error: "exit code 1" },
      expected: { state: "failed", osc7501: "state=error" },
    },
    {
      label: "failed (undefined error)",
      input: { status: "failed", error: undefined },
      expected: { state: "failed", osc7501: "state=error" },
    },
    {
      label: "failed (null error)",
      input: { status: "failed", error: null },
      expected: { state: "failed", osc7501: "state=error" },
    },
    { label: "timed_out", input: { status: "timed_out" }, expected: { state: "failed", osc7501: "state=error" } },
    {
      label: "callback_failed",
      input: { status: "callback_failed" },
      expected: { state: "failed", osc7501: "state=error" },
    },
    {
      label: "worker_lost",
      input: { status: "worker_lost" },
      expected: { state: "failed", message: "worker lost", osc7501: "state=error" },
    },
  ]

  it.each(cases)("maps $label correctly", ({ input, expected }) => {
    expect(displayState(input)).toEqual(expected)
  })
})
