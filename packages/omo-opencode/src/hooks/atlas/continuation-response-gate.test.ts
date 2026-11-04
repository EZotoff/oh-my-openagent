import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  MAX_FROZEN_DIRECTIVES_SINCE_STATE_CHANGE,
  MAX_NO_OP_DIRECTIVES_SINCE_STATE_CHANGE,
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

  function assess(f: ReturnType<typeof makeFixture>, client = f.client) {
    return assessContinuationResponse({
      client,
      sessionID: "s1",
      sessionState: f.state,
      planPath: f.planPath,
      boulderStatePath: f.boulderStatePath,
      planName: "p",
    })
  }

  test("no prior directive proceeds; already-assessed directive is not double-counted", async () => {
    const f = makeFixture()
    try {
      expect(await assess(f)).toBe("proceed")
      noteContinuationDirectiveInjected({
        sessionState: f.state,
        planPath: f.planPath,
        boulderStatePath: f.boulderStatePath,
      })
      expect(await assess(f)).toBe("proceed")
      expect(f.state.noOpContinuationsSinceStateChange).toBe(1)
      // Second idle without a new directive must not count the same round again.
      expect(await assess(f)).toBe("proceed")
      expect(f.state.noOpContinuationsSinceStateChange).toBe(1)
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  test("no-op directives accumulate to needs-operator only across distinct directives", async () => {
    const f = makeFixture()
    try {
      let verdict: ContinuationGateVerdict = "proceed"
      for (let i = 0; i < MAX_NO_OP_DIRECTIVES_SINCE_STATE_CHANGE; i++) {
        noteContinuationDirectiveInjected({
          sessionState: f.state,
          planPath: f.planPath,
          boulderStatePath: f.boulderStatePath,
        })
        verdict = await assess(f)
      }
      expect(f.state.noOpContinuationsSinceStateChange).toBe(MAX_NO_OP_DIRECTIVES_SINCE_STATE_CHANGE)
      expect(verdict).toBe("needs_operator")
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  test("tool rounds do not reset the no-op count; only state change resets", async () => {
    const f = makeFixture()
    const toolTime = Date.now() + 60_000
    const clientWithTools = makeClient([
      { role: "assistant", info: { time: { created: toolTime } }, parts: [{ type: "tool", tool: "edit", state: {} }] },
    ])
    try {
      // Directive 1: no tools → no-op 1
      noteContinuationDirectiveInjected({ sessionState: f.state, planPath: f.planPath, boulderStatePath: f.boulderStatePath })
      await assess(f)
      expect(f.state.noOpContinuationsSinceStateChange).toBe(1)

      // Directive 2: tools ran, state unchanged → no-op stays (not reset), frozen accrues
      noteContinuationDirectiveInjected({ sessionState: f.state, planPath: f.planPath, boulderStatePath: f.boulderStatePath })
      await assess(f, clientWithTools)
      expect(f.state.noOpContinuationsSinceStateChange).toBe(1)
      expect(f.state.frozenContinuationsSinceStateChange).toBe(2)

      // State change resets everything
      writeFileSync(f.planPath, "## TODOs\n- [x] 1. Task\n")
      noteContinuationDirectiveInjected({ sessionState: f.state, planPath: f.planPath, boulderStatePath: f.boulderStatePath })
      writeFileSync(f.planPath, "## TODOs\n- [x] 1. Task\n- [ ] 2. Next\n")
      expect(await assess(f, clientWithTools)).toBe("proceed")
      expect(f.state.noOpContinuationsSinceStateChange).toBe(0)
      expect(f.state.frozenContinuationsSinceStateChange).toBe(0)
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  test("frozen directives hit the hard cap even with tools every round", async () => {
    const f = makeFixture()
    const toolTime = Date.now() + 60_000
    const clientWithTools = makeClient([
      { role: "assistant", info: { time: { created: toolTime } }, parts: [{ type: "tool", tool: "bash", state: {} }] },
    ])
    try {
      let verdict: ContinuationGateVerdict = "proceed"
      for (let i = 0; i < MAX_FROZEN_DIRECTIVES_SINCE_STATE_CHANGE; i++) {
        noteContinuationDirectiveInjected({ sessionState: f.state, planPath: f.planPath, boulderStatePath: f.boulderStatePath })
        verdict = await assess(f, clientWithTools)
      }
      expect(f.state.frozenContinuationsSinceStateChange).toBe(MAX_FROZEN_DIRECTIVES_SINCE_STATE_CHANGE)
      expect(verdict).toBe("needs_operator")
      expect(f.state.noOpContinuationsSinceStateChange ?? 0).toBe(0)
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })
})
