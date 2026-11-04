import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  MAX_CONSECUTIVE_FROZEN_PLAN_CONTINUATIONS,
  MAX_CONSECUTIVE_NO_OP_CONTINUATIONS,
  assessContinuationResponse,
  hashFileContents,
  noteContinuationDirectiveInjected,
  sessionHasTangibleToolActivitySince,
} from "./continuation-response-gate"
import type { ContinuationGateVerdict } from "./continuation-response-gate"
import type { SessionState } from "./types"

function makeState(): SessionState {
  return { promptFailureCount: 0 }
}

function makeClient(messages: Array<Record<string, unknown>>): {
  session: { messages: (input: { path: { id: string } }) => Promise<unknown> }
} {
  return {
    session: {
      messages: async () => messages,
    },
  }
}

describe("hashFileContents", () => {
  test("hashes file content, not path", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-hash-"))
    try {
      const a = join(dir, "a.md")
      const b = join(dir, "b.md")
      writeFileSync(a, "same")
      writeFileSync(b, "same")
      expect(hashFileContents([a])).toBe(hashFileContents([b]))
      writeFileSync(b, "different")
      expect(hashFileContents([a])).not.toBe(hashFileContents([b]))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("missing and unreadable paths hash deterministically", () => {
    expect(hashFileContents([null, undefined])).toBe(hashFileContents([null, undefined]))
    expect(hashFileContents(["/nonexistent/path"])).toBe(hashFileContents(["/also/nonexistent"]))
  })
})

describe("sessionHasTangibleToolActivitySince", () => {
  afterEach(() => {
    mock.restore()
  })

  test("detects tangible tools after the cutoff", async () => {
    const client = makeClient([
      {
        role: "assistant",
        info: { time: { created: 2000 } },
        parts: [{ type: "tool", tool: "read", state: {} }],
      },
      {
        role: "assistant",
        info: { time: { created: 3000 } },
        parts: [{ type: "tool", tool: "bash", state: {} }],
      },
    ])
    expect(await sessionHasTangibleToolActivitySince(client, "s1", 2500)).toBe(true)
    expect(await sessionHasTangibleToolActivitySince(client, "s1", 3500)).toBe(false)
  })

  test("non-tangible tools do not count", async () => {
    const client = makeClient([
      {
        role: "assistant",
        info: { time: { created: 2000 } },
        parts: [{ type: "tool", tool: "grep", state: {} }],
      },
    ])
    expect(await sessionHasTangibleToolActivitySince(client, "s1", 1000)).toBe(false)
  })

  test("read failure resolves to activity (never falsely stalls)", async () => {
    const client = {
      session: {
        messages: async () => {
          throw new Error("boom")
        },
      },
    }
    expect(await sessionHasTangibleToolActivitySince(client, "s1", 0)).toBe(true)
  })
})

describe("assessContinuationResponse", () => {
  function makeFixture(planBody = "## TODOs\n- [ ] 1. Task\n") {
    const dir = mkdtempSync(join(tmpdir(), "gate-"))
    const planPath = join(dir, "plan.md")
    const boulderStatePath = join(dir, "boulder.json")
    writeFileSync(planPath, planBody)
    writeFileSync(boulderStatePath, "{}")
    return {
      dir,
      planPath,
      boulderStatePath,
      client: makeClient([]),
      state: makeState(),
    }
  }

  test("first directive (no prior injection) proceeds", async () => {
    const f = makeFixture()
    try {
      const verdict = await assessContinuationResponse({
        client: f.client,
        sessionID: "s1",
        sessionState: f.state,
        planPath: f.planPath,
        boulderStatePath: f.boulderStatePath,
        planName: "p",
      })
      expect(verdict).toBe("proceed")
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  test("two consecutive no-op rounds stall as needs-operator", async () => {
    const f = makeFixture()
    try {
      noteContinuationDirectiveInjected({
        sessionState: f.state,
        planPath: f.planPath,
        boulderStatePath: f.boulderStatePath,
      })
      const assess = () =>
        assessContinuationResponse({
          client: f.client,
          sessionID: "s1",
          sessionState: f.state,
          planPath: f.planPath,
          boulderStatePath: f.boulderStatePath,
          planName: "p",
        })

      expect(await assess()).toBe("proceed")
      expect(f.state.consecutiveNoOpContinuations).toBe(1)
      expect(await assess()).toBe("needs_operator")
      expect(f.state.consecutiveNoOpContinuations).toBe(MAX_CONSECUTIVE_NO_OP_CONTINUATIONS)
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  test("plan state change resets both counters", async () => {
    const f = makeFixture()
    try {
      noteContinuationDirectiveInjected({
        sessionState: f.state,
        planPath: f.planPath,
        boulderStatePath: f.boulderStatePath,
      })
      const assess = () =>
        assessContinuationResponse({
          client: f.client,
          sessionID: "s1",
          sessionState: f.state,
          planPath: f.planPath,
          boulderStatePath: f.boulderStatePath,
          planName: "p",
        })

      expect(await assess()).toBe("proceed")
      writeFileSync(f.planPath, "## TODOs\n- [x] 1. Task\n")
      expect(await assess()).toBe("proceed")
      expect(f.state.consecutiveNoOpContinuations).toBe(0)
      expect(f.state.consecutivePlanFrozenContinuations).toBe(0)
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  test("tool activity resets no-op counter but frozen rounds still hit the hard cap", async () => {
    const f = makeFixture()
    const clientWithTools = makeClient([
      { role: "assistant", info: { time: { created: Date.now() + 5000 } }, parts: [{ type: "tool", tool: "edit", state: {} }] },
    ])
    try {
      noteContinuationDirectiveInjected({
        sessionState: f.state,
        planPath: f.planPath,
        boulderStatePath: f.boulderStatePath,
      })
      const assess = () =>
        assessContinuationResponse({
          client: clientWithTools,
          sessionID: "s1",
          sessionState: f.state,
          planPath: f.planPath,
          boulderStatePath: f.boulderStatePath,
          planName: "p",
        })

      let verdict: ContinuationGateVerdict = "proceed"
      for (let i = 0; i < MAX_CONSECUTIVE_FROZEN_PLAN_CONTINUATIONS - 1; i++) {
        verdict = await assess()
        expect(verdict).toBe("proceed")
        expect(f.state.consecutiveNoOpContinuations).toBe(0)
      }
      verdict = await assess()
      expect(verdict).toBe("needs_operator")
      expect(f.state.consecutivePlanFrozenContinuations).toBe(MAX_CONSECUTIVE_FROZEN_PLAN_CONTINUATIONS)
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })
})
