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
  ) => Promise<{ retried: boolean; deferred: boolean; stale: boolean; ownedAttemptID?: string }>
}

function cast<T>(value: unknown): T {
  return value as T
}

const NON_QUOTA_RETRYABLE_MESSAGE = "Rate limit reached for requests"
const QUOTA_MESSAGE = "Subscription quota exceeded. You can continue using free models."

function createRunningTask(overrides: Partial<BackgroundTask> & { id: string; sessionId: string }): BackgroundTask {
  return {
    parentMessageId: "mock-message-id",
    description: "owned-attempt cleanup task",
    prompt: "test prompt",
    agent: "sisyphus",
    status: "running",
    startedAt: new Date(),
    parentSessionId: "parent-session-owned",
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

describe("BackgroundManager ownership-gated failure cleanup after genuine in-place dispatch failure (EZ-PATCH: quota-only-fallback-bg, F3-fix round-4)", () => {
  test("#given a genuine in-place dispatch failure where the retry-owned attempt still owns the task #when session.error failure handling resumes #then cleanup and parent failure notification RUN", async () => {
    // given
    const sessionID = "ses-owned-attempt-cleanup"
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
        // no visible assistant output → the handler takes the in-place branch
        messages: async () => ({ data: [] }),
        // inactive session: post-delay + in-place probes report no re-activation
        status: async () => ({ data: {} }),
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-owned-cleanup",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

    const clock = installRuntimeFallbackTestClock(0)

    // when - a non-quota retryable session.error enters the same-model backoff;
    // the retry commits a new in-place attempt and its re-prompt dispatch
    // genuinely FAILS (promptAsync throws).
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

    // then - the retry flow owned the failed attempt at the moment of cleanup:
    // cleanup (error finalization + parent failure notification) MUST run —
    // the attempt must not be left running with no failure handling.
    expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    expect(task.currentAttemptID).not.toBe("attempt-1")
    expect(task.status).toBe("error")
    expect(task.error).toBeDefined()
    expect(notifySpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(internals.verifySessionExists).toHaveBeenCalledTimes(1)

    manager.shutdown()
  })

  test("#given a genuine in-place dispatch failure after the attempt was replaced during the dispatch await #when session.error failure handling resumes #then cleanup is skipped and the replacement attempt is untouched", async () => {
    // given
    const sessionID = "ses-owned-attempt-replaced"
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
      id: "task-owned-replaced",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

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

    // then - cleanup skipped, replacement untouched, no parent notification
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.currentAttemptID).toBe("attempt-foreign")
    expect(task.attempts?.[2]?.status).toBe("running")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(0)

    manager.shutdown()
  })

  test("#given a genuine quota-path in-place dispatch failure where its attempt still owns the task #when session.error failure handling resumes #then cleanup and parent failure notification RUN (sanctioned cleanup-gate delta)", async () => {
    // given - control test for the sanctioned quota-path behavior change: the
    // quota chain-selection/dispatch code is untouched, but a genuine quota
    // dispatch failure whose attempt owns the task now runs failure cleanup
    // (round-3's blanket attempt-identity skip orphaned it).
    const sessionID = "ses-quota-owned-cleanup"
    const promptAsyncMock = mock(async () => {
      throw new Error("quota fallback re-prompt rejected by server")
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
      id: "task-quota-owned-cleanup",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

    // when - quota exhaustion advances the chain into the in-place branch
    // (no backoff); the fallback re-prompt dispatch genuinely fails.
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APIError", message: QUOTA_MESSAGE, statusCode: 402 },
      errorName: "APIError",
      errorMessage: QUOTA_MESSAGE,
    })
    await handling
    await flushMicrotasks()

    // then - cleanup + parent failure notification run
    expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    expect(task.currentAttemptID).not.toBe("attempt-1")
    expect(task.status).toBe("error")
    expect(task.error).toBeDefined()
    expect(notifySpy.mock.calls.length).toBeGreaterThanOrEqual(1)

    manager.shutdown()
  })

  test("#given a genuine quota-path dispatch failure after the attempt was replaced during the dispatch await #when session.error failure handling resumes #then cleanup is skipped and the replacement attempt is untouched", async () => {
    // given
    const sessionID = "ses-quota-owned-replaced"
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
      id: "task-quota-owned-replaced",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

    // when
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APIError", message: QUOTA_MESSAGE, statusCode: 402 },
      errorName: "APIError",
      errorMessage: QUOTA_MESSAGE,
    })
    // park on the fallback re-prompt dispatch
    for (let i = 0; i < 200 && promptAsyncMock.mock.calls.length < 1; i += 1) {
      await Promise.resolve()
    }
    expect(promptAsyncMock.mock.calls.length).toBe(1)
    expect(task.currentAttemptID).not.toBe("attempt-1")
    // a competing owner replaces the attempt while the dispatch is in flight
    task.attempts = [
      ...(task.attempts ?? []),
      ...createAttempt(sessionID, "attempt-foreign"),
    ]
    task.currentAttemptID = "attempt-foreign"
    rejectPromptAsync(new Error("quota fallback re-prompt rejected by server"))
    await handling
    await flushMicrotasks()

    // then - cleanup skipped, replacement untouched, no parent notification
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.currentAttemptID).toBe("attempt-foreign")
    expect(task.attempts?.[2]?.status).toBe("running")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(0)

    manager.shutdown()
  })

  test("#given a genuine in-place dispatch failure #when the manager wrapper is called directly #then it resolves with the retry-owned attempt ID", async () => {
    // given
    const sessionID = "ses-wrapper-owned-attempt"
    const promptAsyncMock = mock(async () => {
      throw new Error("in-place re-prompt rejected by server")
    })
    const client = {
      session: {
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
      id: "task-wrapper-owned-attempt",
      sessionId: sessionID,
      attempts: createAttempt(sessionID, "attempt-1"),
      currentAttemptID: "attempt-1",
    })

    const clock = installRuntimeFallbackTestClock(0)

    // when
    const outcomePromise = internals.tryFallbackRetry(
      task,
      { name: "APITestError", message: NON_QUOTA_RETRYABLE_MESSAGE, statusCode: 429 },
      "session.error",
    )
    await Promise.resolve()
    await clock.advanceBy(1000)
    const outcome = await outcomePromise

    // then - the wrapper reports the attempt the retry flow owned when it
    // failed, so call sites can gate cleanup on THAT attempt's ownership.
    expect(outcome.retried).toBe(false)
    expect(outcome.deferred).toBe(false)
    expect(outcome.stale).toBe(false)
    expect(outcome.ownedAttemptID).toBeDefined()
    expect(outcome.ownedAttemptID).toBe(task.currentAttemptID)
    expect(outcome.ownedAttemptID).not.toBe("attempt-1")

    manager.shutdown()
  })
})
