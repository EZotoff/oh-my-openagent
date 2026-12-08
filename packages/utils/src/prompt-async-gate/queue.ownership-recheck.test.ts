import { afterEach, describe, expect, mock, test } from "bun:test"
import { clearPromptQueueStateForTesting, enqueueInternalPrompt, getQueuedPromptBlocker } from "./queue"
import { clearPromptReservationsForTesting } from "./reservations"
import { dispatchInternalPrompt } from "../prompt-async-gate"
import { clearRecentPromptDispatchesForTesting } from "./recent-dispatches"
import { resetPromptGateTimingForTesting } from "./timing"

afterEach(() => {
  clearPromptReservationsForTesting()
  clearPromptQueueStateForTesting()
  clearRecentPromptDispatchesForTesting()
  resetPromptGateTimingForTesting()
})

function createEntry(overrides: {
  sessionID: string
  dispatch: (input: unknown) => Promise<unknown>
  ownershipRecheck?: (sessionID: string) => boolean
}) {
  return {
    id: 1,
    sessionID: overrides.sessionID,
    sessionName: "promptAsync" as const,
    client: { session: { status: async () => ({ data: {} }) } },
    input: { path: { id: overrides.sessionID } },
    source: "queue-ownership-recheck-test",
    dedupeKey: `queue-recheck-${overrides.sessionID}`,
    settleMs: 0,
    postDispatchHoldMs: 0,
    semanticDedupeHoldMs: 0,
    dispatchTimeoutMs: 5000,
    queueRetryMs: 1000,
    checkStatus: true,
    checkToolState: false,
    dispatch: overrides.dispatch,
    ...(overrides.ownershipRecheck ? { ownershipRecheck: overrides.ownershipRecheck } : {}),
  }
}

describe("prompt-async-gate queued-send ownership recheck (EZ-PATCH: quota-only-fallback-bg, F3-fix round-5)", () => {
  test("#given a queued entry whose ownership recheck fails at drain time #when the queue drains #then the send is not made and the entry is consumed (skipped)", async () => {
    // given - a stale queued re-prompt whose owner lost the session while
    // the entry sat in the queue: the recheck must intercept the drain-time
    // send instead of blindly dispatching on idle.
    const sessionID = "ses-queue-recheck-false"
    const dispatchMock = mock(async () => ({ dispatched: true }))
    const recheckMock = mock(() => false)
    const entry = createEntry({
      sessionID,
      dispatch: dispatchMock,
      ownershipRecheck: recheckMock,
    })

    // when
    const result = await enqueueInternalPrompt(entry)

    // then - no send, entry consumed via the existing not-active/reserved
    // skip handling (removed from the queue)
    expect(recheckMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock).not.toHaveBeenCalled()
    expect(result.status).toBe("ownership-lost")
    expect(getQueuedPromptBlocker(sessionID)).toBeUndefined()
  })

  test("#given a queued entry whose ownership recheck passes at drain time #when the queue drains #then the send is made normally", async () => {
    // given
    const sessionID = "ses-queue-recheck-true"
    const dispatchMock = mock(async () => ({ dispatched: true }))
    const recheckMock = mock(() => true)
    const entry = createEntry({
      sessionID,
      dispatch: dispatchMock,
      ownershipRecheck: recheckMock,
    })

    // when
    const result = await enqueueInternalPrompt(entry)

    // then
    expect(recheckMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe("dispatched")
  })

  test("#given a queued entry with no ownership recheck (quota path) #when the queue drains #then behavior is identical to today (normal send)", async () => {
    // given - the quota path enqueues without a recheck: drain behavior must
    // stay byte-identical.
    const sessionID = "ses-queue-recheck-unset"
    const dispatchMock = mock(async () => ({ dispatched: true }))
    const entry = createEntry({
      sessionID,
      dispatch: dispatchMock,
    })

    // when
    const result = await enqueueInternalPrompt(entry)

    // then
    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe("dispatched")
    expect(getQueuedPromptBlocker(sessionID)).toBeUndefined()
  })

  test("#given dispatch args carrying an ownership recheck on the enqueue route #when the queue drains #then the recheck reaches the queued send (not only the direct send)", async () => {
    // given - the same-model active→enqueue fallback passes
    // ownershipRecheck in the dispatch args; the entry must carry it into
    // the queue so the drain-time send is rechecked. Pre-round-5 the recheck
    // reached only the direct (defer) route and the queued send dispatched
    // blindly.
    const sessionID = "ses-queue-recheck-forwarded"
    const promptAsyncMock = mock(async () => ({ dispatched: true }))
    const client = {
      session: {
        status: async () => ({ data: {} }),
        messages: async () => ({ data: [] }),
        promptAsync: promptAsyncMock,
      },
    }
    const recheckMock = mock(() => false)

    // when - default async dispatch (enqueue route) with a failing recheck
    const result = await dispatchInternalPrompt({
      mode: "async",
      client,
      sessionID,
      source: "queue-recheck-forwarded-test",
      settleMs: 0,
      checkToolState: false,
      dedupeKey: `forwarded-${sessionID}`,
      ownershipRecheck: recheckMock,
      input: { path: { id: sessionID }, body: {} },
    })

    // then - the queued send is intercepted: no promptAsync call, the
    // ownership-lost result propagates to the enqueue caller.
    expect(recheckMock).toHaveBeenCalledTimes(1)
    expect(promptAsyncMock).not.toHaveBeenCalled()
    expect(result.status).toBe("ownership-lost")
    expect(getQueuedPromptBlocker(sessionID)).toBeUndefined()
  })
})
