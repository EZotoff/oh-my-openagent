import { afterEach, describe, expect, mock, test } from "bun:test"
import { clearPromptReservationsForTesting } from "./reservations"
import { dispatchAfterSessionIdle } from "./session-idle-dispatch"

afterEach(() => {
  clearPromptReservationsForTesting()
})

function createArgs(overrides: {
  sessionID: string
  status: () => Promise<unknown>
  dispatch: () => Promise<unknown>
  ownershipRecheck?: (sessionID: string) => boolean
}) {
  return {
    sessionName: "promptAsync" as const,
    client: { session: { status: overrides.status } },
    sessionID: overrides.sessionID,
    input: { path: { id: overrides.sessionID } },
    source: "gate-ownership-recheck-test",
    dedupeKey: `recheck-${overrides.sessionID}`,
    settleMs: 0,
    postDispatchHoldMs: 0,
    semanticDedupeHoldMs: 0,
    dispatchTimeoutMs: 5000,
    checkStatus: true,
    checkToolState: false,
    dispatch: overrides.dispatch,
    ...(overrides.ownershipRecheck ? { ownershipRecheck: overrides.ownershipRecheck } : {}),
  }
}

describe("prompt-async-gate send-time ownership recheck (EZ-PATCH: quota-only-fallback-bg, F3-fix round-4)", () => {
  test("#given the session-status probe passes but ownership transfers while it is pending #when the recheck callback reports the session is no longer owned #then the send is intercepted (dispatch not called) and the result is ownership-lost", async () => {
    // given
    const sessionID = "ses-gate-recheck-race"
    let resolveStatus: (payload: unknown) => void = () => {}
    const pendingStatus = new Promise<unknown>((resolve) => { resolveStatus = resolve })
    const statusMock = mock(() => pendingStatus)
    const dispatchMock = mock(async () => ({ dispatched: true }))
    let ownershipHeld = true
    const recheckMock = mock(() => ownershipHeld)
    const args = createArgs({
      sessionID,
      status: statusMock,
      dispatch: dispatchMock,
      ownershipRecheck: recheckMock,
    })

    // when - the gate's liveness probe parks; ownership transfers to a
    // competing driver; the probe then resolves inactive (probe passes).
    const resultPromise = dispatchAfterSessionIdle(args)
    for (let i = 0; i < 40 && statusMock.mock.calls.length < 1; i += 1) {
      await Promise.resolve()
    }
    expect(statusMock.mock.calls.length).toBe(1)
    ownershipHeld = false
    resolveStatus({ data: {} })
    const result = await resultPromise

    // then - no send: the dispatch mock is never invoked
    expect(dispatchMock).not.toHaveBeenCalled()
    expect(result.status).toBe("ownership-lost")

    // a second gate dispatch under the same reservation release is not needed;
    // the reservation was finished without a post-dispatch hold
  })

  test("#given no ownershipRecheck is provided #when the probe resolves inactive #then the gate dispatches as before (no behavior change when unset)", async () => {
    // given
    const sessionID = "ses-gate-recheck-unset"
    const statusMock = mock(async () => ({ data: {} }))
    const dispatchMock = mock(async () => ({ dispatched: true }))
    const args = createArgs({
      sessionID,
      status: statusMock,
      dispatch: dispatchMock,
    })

    // when
    const result = await dispatchAfterSessionIdle(args)

    // then
    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe("dispatched")
  })

  test("#given the recheck still reports ownership #when the probe resolves inactive #then the gate dispatches", async () => {
    // given
    const sessionID = "ses-gate-recheck-held"
    const statusMock = mock(async () => ({ data: {} }))
    const dispatchMock = mock(async () => ({ dispatched: true }))
    const recheckMock = mock(() => true)
    const args = createArgs({
      sessionID,
      status: statusMock,
      dispatch: dispatchMock,
      ownershipRecheck: recheckMock,
    })

    // when
    const result = await dispatchAfterSessionIdle(args)

    // then
    expect(recheckMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(result.status).toBe("dispatched")
  })
})
