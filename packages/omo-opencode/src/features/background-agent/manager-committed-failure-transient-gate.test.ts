import { tmpdir } from "node:os"
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "../../hooks/runtime-fallback/test-timeout-clock.test-support"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

type ManagerWithInternals = {
  handleSessionErrorEvent: (args: {
    task: BackgroundTask
    errorInfo: { name?: string; message?: string; statusCode?: number }
    errorName: string | undefined
    errorMessage: string | undefined
  }) => Promise<void>
  notifyParentSession: (task: BackgroundTask) => Promise<void>
  verifySessionExists: (sessionID: string) => Promise<boolean>
  tryFallbackRetry: (
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    source: string,
  ) => Promise<{ retried: boolean; deferred: boolean; stale: boolean; ownedAttemptID?: string; ownedAttemptSameModel?: boolean }>
}

function cast<T>(value: unknown): T {
  return value as T
}

const NON_QUOTA_RETRYABLE_MESSAGE = "Rate limit reached for requests"

function createRunningTask(overrides: Partial<BackgroundTask> & { id: string; sessionId: string }): BackgroundTask {
  return {
    parentMessageId: "mock-message-id",
    description: "committed-failure transient gate task",
    prompt: "test prompt",
    agent: "sisyphus",
    status: "running",
    startedAt: new Date(),
    parentSessionId: "parent-session-transient-gate",
    model: { providerID: "provider-a", modelID: "original-model" },
    fallbackChain: [
      { model: "fallback-model-1", providers: ["provider-a"], variant: undefined },
    ],
    attemptCount: 0,
    ...overrides,
  }
}

function createAttempt(sessionID: string, attemptId: string, status: "running" | "error" = "running"): BackgroundTask["attempts"] {
  return [
    {
      attemptId,
      attemptNumber: Number(attemptId.split("-")[1]) || 1,
      sessionId: sessionID,
      providerId: "provider-a",
      modelId: "original-model",
      status,
      startedAt: new Date(),
    },
  ]
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await Promise.resolve()
  }
}

afterEach(() => {
  restoreRuntimeFallbackTestClock()
})

describe("BackgroundManager transient-exit gate after committed-dispatch failure (EZ-PATCH: quota-only-fallback-bg, F3-fix round-5, retry-kind-aware round-7)", () => {
  test("#given a QUOTA-classified committed in-place dispatch failure with a still-alive session and a non-terminal error #when session.error failure handling resumes #then legacy transient exit (no finalize, no parent notification)", async () => {
    // given - F3-fix round-7 (CRITICAL): the committed attempt came from the
    // QUOTA chain-advancement path, not the same-model retry path. The
    // round-5 gate keyed on attempt identity alone, so this quota
    // committed-dispatch failure fell through to finalize+notify, breaking
    // quota behavior identity (quota errors are non-terminal per
    // error-classifier: the task-level flow keeps its legacy transient
    // exit). Retry-kind fix: only same-model commits take the finalize path.
    const sessionID = "ses-quota-committed-transient"
    const QUOTA_MESSAGE = "Out of credits"
    const promptAsyncMock = mock(async () => {
      throw new Error("in-place quota re-prompt rejected by server")
    })
    const client = {
      session: {
        get: async () => ({ data: { directory: tmpdir() } }),
        create: async () => ({ data: { id: sessionID } }),
        prompt: async () => ({}),
        promptAsync: promptAsyncMock,
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-quota-committed",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    // the session shell still verifies as alive
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => true)

    const clock = installRuntimeFallbackTestClock(0)

    // when - a quota exhaustion session.error commits an in-place retry
    // attempt (chain advancement, no same-model backoff) whose re-prompt
    // dispatch genuinely fails; the session still looks alive and the
    // error is non-terminal.
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: QUOTA_MESSAGE, statusCode: 402 },
      errorName: "APITestError",
      errorMessage: QUOTA_MESSAGE,
    })
    await Promise.resolve()
    await clock.advanceBy(1000)
    await handling
    await flushMicrotasks()

    // then - legacy transient exit: the quota committed attempt keeps the
    // pre-round-5 semantics (no finalize, no parent notification) even
    // though a retry attempt was committed and its dispatch failed.
    expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    expect(task.currentAttemptID).not.toBe("attempt-1")
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(1)

    manager.shutdown()
  })

  test("#given a committed in-place dispatch failure with a still-alive session and a transient error #when session.error failure handling resumes #then cleanup and parent failure notification RUN (no hang)", async () => {
    // given - the retry flow committed its in-place retry attempt and the
    // re-prompt dispatch genuinely FAILED, but the session still verifies as
    // alive and the error class is transient. The pre-round-5 code exited
    // through the "treating as transient" path here, orphaning the committed
    // attempt: no finalize, no parent notification — the task hangs.
    const sessionID = "ses-committed-failure-alive"
    const promptAsyncMock = mock(async () => {
      throw new Error("in-place re-prompt rejected by server")
    })
    const client = {
      session: {
        get: async () => ({ data: { directory: tmpdir() } }),
        create: async () => ({ data: { id: sessionID } }),
        prompt: async () => ({}),
        promptAsync: promptAsyncMock,
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-committed-alive",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    // the session shell still verifies as alive
    spyOn(internals, "verifySessionExists").mockImplementation(async () => true)

    const clock = installRuntimeFallbackTestClock(0)

    // when - a non-quota retryable session.error commits an in-place retry
    // attempt whose re-prompt dispatch genuinely fails; the session still
    // looks alive and the error is transient.
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: NON_QUOTA_RETRYABLE_MESSAGE, statusCode: 429 },
      errorName: "APITestError",
      errorMessage: NON_QUOTA_RETRYABLE_MESSAGE,
    })
    await Promise.resolve()
    await clock.advanceBy(1000)
    await handling
    await flushMicrotasks()

    // then - the transient exit is gated on the UNCOMMITTED path: a
    // committed attempt whose dispatch failed proceeds to the
    // ownership-gated failure cleanup (finalize + parent notification).
    expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    expect(task.currentAttemptID).not.toBe("attempt-1")
    expect(task.status).toBe("error")
    expect(task.error).toBeDefined()
    expect(notifySpy.mock.calls.length).toBeGreaterThanOrEqual(1)

    manager.shutdown()
  })

  test("#given a committed in-place dispatch failure after the attempt was replaced during the dispatch await #when the session still verifies as alive #then cleanup is skipped and the replacement attempt is untouched", async () => {
    // given
    const sessionID = "ses-committed-failure-replaced"
    let rejectPromptAsync: ((error: Error) => void) = () => {}
    const pendingPromptAsync = new Promise<unknown>((_resolve, reject) => { rejectPromptAsync = reject })
    const promptAsyncMock = mock(async () => pendingPromptAsync)
    const client = {
      session: {
        get: async () => ({ data: { directory: tmpdir() } }),
        create: async () => ({ data: { id: sessionID } }),
        prompt: async () => ({}),
        promptAsync: promptAsyncMock,
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-committed-replaced",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => true)

    const clock = installRuntimeFallbackTestClock(0)

    // when
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: NON_QUOTA_RETRYABLE_MESSAGE, statusCode: 429 },
      errorName: "APITestError",
      errorMessage: NON_QUOTA_RETRYABLE_MESSAGE,
    })
    await Promise.resolve()
    await clock.advanceBy(1000)
    // park on the in-place re-prompt dispatch (the gate's promptAsync call)
    for (let i = 0; i < 200 && promptAsyncMock.mock.calls.length < 1; i += 1) {
      await Promise.resolve()
    }
    expect(promptAsyncMock.mock.calls.length).toBe(1)
    const retryAttemptID = task.currentAttemptID
    expect(retryAttemptID).not.toBe("attempt-1")
    // a competing owner replaces the attempt while the dispatch is in flight
    task.attempts = [
      ...(task.attempts ?? []),
      ...createAttempt(sessionID, "attempt-foreign"),
    ]
    task.currentAttemptID = "attempt-foreign"
    // the dispatch then genuinely fails
    rejectPromptAsync(new Error("in-place re-prompt rejected by server"))
    await handling
    await flushMicrotasks()

    // then - the ownership-gated cleanup skips: the attempt was replaced, so
    // even with a live-looking session the failure handling must not touch
    // the replacement attempt.
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.currentAttemptID).toBe("attempt-foreign")
    expect(task.attempts?.[2]?.status).toBe("running")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(0)

    manager.shutdown()
  })

  test("#given an uncommitted failure (wrapper reports no owned attempt) with a still-alive session and a transient error #when session.error failure handling resumes #then the transient exit behaves exactly as before", async () => {
    // given - old-shape wrapper return (no ownedAttemptID): the retry flow
    // did not commit an attempt for this failure. The transient exit must
    // stay reachable: no finalize, no parent notification.
    const sessionID = "ses-uncommitted-transient"
    const client = {
      session: {
        get: async () => ({ data: { directory: tmpdir() } }),
        create: async () => ({ data: { id: sessionID } }),
        prompt: async () => ({}),
        promptAsync: async () => ({}),
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-uncommitted-transient",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => true)
    spyOn(internals, "tryFallbackRetry").mockImplementation(async () => ({
      retried: false,
      deferred: false,
      stale: false,
    }))

    // when
    await internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: NON_QUOTA_RETRYABLE_MESSAGE, statusCode: 429 },
      errorName: "APITestError",
      errorMessage: NON_QUOTA_RETRYABLE_MESSAGE,
    })
    await flushMicrotasks()

    // then - transient exit unchanged: task untouched, session probed
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.currentAttemptID).toBe("attempt-1")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(1)

    manager.shutdown()
  })

  test("#given an uncommitted failure (wrapper reports the pre-retry attempt as owned) with a still-alive session and a transient error #when session.error failure handling resumes #then the transient exit behaves exactly as before", async () => {
    // given - entry-report shape (round-4 onOwnedAttempt at handler entry):
    // ownedAttemptID equals the pre-retry attempt. The retry flow did NOT
    // commit a retry attempt for this failure, so the transient exit must
    // stay reachable exactly as before.
    const sessionID = "ses-uncommitted-entry-report"
    const client = {
      session: {
        get: async () => ({ data: { directory: tmpdir() } }),
        create: async () => ({ data: { id: sessionID } }),
        prompt: async () => ({}),
        promptAsync: async () => ({}),
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-uncommitted-entry-report",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => true)
    spyOn(internals, "tryFallbackRetry").mockImplementation(async () => ({
      retried: false,
      deferred: false,
      stale: false,
      ownedAttemptID: "attempt-1",
    }))

    // when
    await internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: NON_QUOTA_RETRYABLE_MESSAGE, statusCode: 429 },
      errorName: "APITestError",
      errorMessage: NON_QUOTA_RETRYABLE_MESSAGE,
    })
    await flushMicrotasks()

    // then - transient exit unchanged: task untouched, no cleanup, no notify
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.currentAttemptID).toBe("attempt-1")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(1)

    manager.shutdown()
  })
})
