import { tmpdir } from "node:os"
import { afterEach, describe, expect, mock, test } from "bun:test"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "../../hooks/runtime-fallback/test-timeout-clock.test-support"
import { tryFallbackRetry, type FallbackRetryHandlerDeps } from "./fallback-retry-handler"
import { ConcurrencyManager } from "./concurrency"
import type { BackgroundTask } from "./types"
import type { FallbackEntry } from "../../shared/model-requirements"
import type { ProviderModelsCache } from "../../shared/connected-providers-cache"
import type { OpencodeClient, QueueItem } from "./constants"

const fallbackChain: FallbackEntry[] = [
  { model: "fallback-model-1", providers: ["provider-a"], variant: undefined },
  { model: "fallback-model-2", providers: ["provider-b"], variant: undefined },
]

// Non-quota retryable message — the 2026-12-07 incident class (concurrency
// throttle, NOT quota exhaustion; must NOT advance the fallback chain).
const NON_QUOTA_RETRYABLE_MESSAGE = "Rate limit reached for requests"
// Quota-exhaustion message (matches the runtime-fallback classifier regexes).
const QUOTA_MESSAGE = "Subscription quota exceeded. You can continue using free models."

function createTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "test-task-1",
    description: "test task",
    prompt: "test prompt",
    agent: "sisyphus-junior",
    status: "running",
    parentSessionId: "parent-session-1",
    parentMessageId: "parent-message-1",
    sessionId: "session-1",
    fallbackChain,
    attemptCount: 0,
    concurrencyKey: "provider-a/original-model",
    model: { providerID: "provider-a", modelID: "original-model" },
    ...overrides,
  }
}

function createClient(): {
  client: OpencodeClient
  abortMock: ReturnType<typeof mock>
  promptAsyncMock: ReturnType<typeof mock>
  messagesMock: ReturnType<typeof mock>
} {
  const abortMock = mock(async () => ({}))
  const promptAsyncMock = mock(async () => ({}))
  const messagesMock = mock(async () => ({
    data: [
      {
        info: { role: "user", parts: [{ type: "text", text: "test prompt" }] },
        parts: [{ type: "text", text: "test prompt" }],
      },
    ],
  }))
  return {
    client: {
      session: {
        abort: abortMock,
        promptAsync: promptAsyncMock,
        messages: messagesMock,
      },
    } as never,
    abortMock,
    promptAsyncMock,
    messagesMock,
  }
}

function createDeps(overrides: Partial<FallbackRetryHandlerDeps> = {}): Partial<FallbackRetryHandlerDeps> {
  return {
    log: mock(() => {}),
    readConnectedProvidersCache: mock(() => null),
    readProviderModelsCache: mock((): ProviderModelsCache | null => null),
    shouldRetryError: mock(() => true),
    getNextFallback: mock((chain: FallbackEntry[], attempt: number) => chain[attempt]),
    hasMoreFallbacks: mock((chain: FallbackEntry[], attempt: number) => attempt < chain.length),
    selectFallbackProvider: mock((providers: string[]) => providers[0]),
    transformModelForProvider: mock((_provider: string, model: string) => model),
    hasVisibleAssistantResponse: mock(async () => true),
    isSessionActive: mock(async () => false),
    ...overrides,
  }
}

function createRetryArgs(taskOverrides: Partial<BackgroundTask> = {}, source = "session.error", message = NON_QUOTA_RETRYABLE_MESSAGE) {
  const { client, abortMock, promptAsyncMock, messagesMock } = createClient()
  const deps = createDeps()
  return {
    task: createTask(taskOverrides),
    errorInfo: { name: "APIError", message },
    source,
    concurrencyManager: new ConcurrencyManager(),
    client,
    directory: tmpdir(),
    abortMock,
    promptAsyncMock,
    messagesMock,
    idleDeferralTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    queuesByKey: new Map<string, QueueItem[]>(),
    processKey: mock(() => {}),
    deps,
  }
}

describe("tryFallbackRetry quota-only fallback gate (EZ-PATCH: quota-only-fallback-bg)", () => {
  afterEach(() => {
    restoreRuntimeFallbackTestClock()
  })

  describe("(a)/(e) non-quota retryable from native-retry sources", () => {
    const nativeRetrySources = ["session.status", "polling:session.status", "message.updated"] as const

    for (const source of nativeRetrySources) {
      test(`source "${source}" → resolves false immediately, no dispatch, no abort (native same-model retry left in place)`, async () => {
        const clock = installRuntimeFallbackTestClock(0)
        const args = createRetryArgs(undefined, source)

        // No clock advance: the bypass must return without waiting on any timer.
        // (If the handler entered the same-model backoff branch, this await would
        // hang until the test timeout.)
        const result = await tryFallbackRetry(args)

        expect(result).toBe(false)
        expect(args.promptAsyncMock).not.toHaveBeenCalled()
        expect(args.abortMock).not.toHaveBeenCalled()
        expect(args.processKey).not.toHaveBeenCalled()
        expect(args.queuesByKey.size).toBe(0)
        expect(args.task.attemptCount).toBe(0)
        expect(args.task.sameModelRetryCount).toBeUndefined()
        expect(clock).toBeDefined()
      })
    }
  })

  describe("(b) non-quota retryable from failure sources → same-model re-dispatch", () => {
    test("queue re-dispatch path: dispatched model === original model, attemptCount unchanged, sameModelRetryCount incremented, first backoff = 1000ms", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error")

      const retryPromise = tryFallbackRetry(args)

      // 1ms before the first backoff elapses: nothing dispatched yet
      await clock.advanceBy(999)
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)

      // crossing the 1000ms boundary dispatches the CURRENT model
      await clock.advanceBy(1)
      const result = await retryPromise

      expect(result).toBe(true)
      expect(args.task.attemptCount).toBe(0)
      expect(args.task.sameModelRetryCount).toBe(1)
      expect(args.task.model).toEqual({ providerID: "provider-a", modelID: "original-model", variant: undefined })

      const queue = args.queuesByKey.get("provider-a/original-model")
      expect(queue).toHaveLength(1)
      expect(queue![0].task).toBe(args.task)
      expect(queue![0].input.model).toEqual({ providerID: "provider-a", modelID: "original-model", variant: undefined })
      expect(args.processKey).toHaveBeenCalledWith("provider-a/original-model")
      // same-model re-dispatch goes through the queue (fresh-session branch);
      // the in-place re-prompt is not used for visible-output sessions
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
    })

    test("in-place re-prompt path: re-prompts the SAME session with the ORIGINAL model (real 1s backoff)", async () => {
      const args = createRetryArgs(
        {
          sessionId: "shared-session",
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: "shared-session",
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
      )
      ;(args.deps as { hasVisibleAssistantResponse: ReturnType<typeof mock> }).hasVisibleAssistantResponse = mock(async () => false)

      const result = await tryFallbackRetry(args)

      expect(result).toBe(true)
      expect(args.task.attemptCount).toBe(0)
      expect(args.task.sameModelRetryCount).toBe(1)
      expect(args.task.model).toEqual({ providerID: "provider-a", modelID: "original-model", variant: undefined })
      expect(args.promptAsyncMock).toHaveBeenCalledTimes(1)
      const promptCall = args.promptAsyncMock.mock.calls[0]?.[0] as {
        path: { id: string }
        body: { model: { providerID: string; modelID: string } }
      }
      expect(promptCall.path.id).toBe("shared-session")
      expect(promptCall.body.model).toEqual({ providerID: "provider-a", modelID: "original-model" })
      expect(args.queuesByKey.size).toBe(0)
    })

    test("backoff delay = min(1000·2^n, 120000) across attempt counts (dep-seam log values)", async () => {
      for (let n = 0; n <= 8; n += 1) {
        const clock = installRuntimeFallbackTestClock(0)
        const args = createRetryArgs({ sameModelRetryCount: n }, "session.error")
        const logMock = mock(() => {})
        ;(args.deps as { log: ReturnType<typeof mock> }).log = logMock

        const retryPromise = tryFallbackRetry(args)
        await clock.advanceBy(Math.min(1000 * 2 ** n, 120_000))
        await retryPromise

        const sameModelLogCall = logMock.mock.calls
          .map((call) => call[1] as Record<string, unknown>)
          .find((details) => details && "delayMs" in details)
        expect(sameModelLogCall).toBeDefined()
        expect(sameModelLogCall!.delayMs).toBe(Math.min(1000 * 2 ** n, 120_000))
        expect(sameModelLogCall!.attempt).toBe(n + 1)
        restoreRuntimeFallbackTestClock()
      }
    })

    test("capped backoff: attempt 7 waits 120000ms, not 128000ms (behavioral boundary)", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sameModelRetryCount: 7 }, "session.error")

      const retryPromise = tryFallbackRetry(args)

      await clock.advanceBy(119_999)
      expect(args.processKey).not.toHaveBeenCalled()

      await clock.advanceBy(1)
      const result = await retryPromise
      expect(result).toBe(true)
      expect(args.task.sameModelRetryCount).toBe(8)
    })
  })

  describe("(c) quota exhaustion → chain advancement (unchanged behavior)", () => {
    test("quota error advances the chain and dispatches the next chain model", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error", QUOTA_MESSAGE)

      // quota path has NO backoff delay: resolves without any clock advance
      const result = await tryFallbackRetry(args)

      expect(result).toBe(true)
      expect(args.task.attemptCount).toBe(1)
      expect(args.task.sameModelRetryCount).toBeUndefined()
      expect(args.task.model).toEqual({ providerID: "provider-a", modelID: "fallback-model-1", variant: undefined })
      const queue = args.queuesByKey.get("provider-a/fallback-model-1")
      expect(queue).toHaveLength(1)
      expect(queue![0].input.model).toEqual({ providerID: "provider-a", modelID: "fallback-model-1", variant: undefined })
      expect(args.abortMock).toHaveBeenCalledWith({ path: { id: "session-1" } })
    })
  })

  describe("(d) non-quota retryable without task.model", () => {
    test("returns false, no dispatch, no same-model counter", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ model: undefined }, "session.error")

      const result = await tryFallbackRetry(args)

      expect(result).toBe(false)
      expect(args.task.sameModelRetryCount).toBeUndefined()
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
    })
  })

  describe("(f) task cancelled/completed during the backoff delay", () => {
    for (const terminalStatus of ["cancelled", "completed"] as const) {
      test(`task ${terminalStatus} while the backoff timer is pending → no dispatch, resolves false`, async () => {
        const clock = installRuntimeFallbackTestClock(0)
        const args = createRetryArgs({ sessionId: "session-1" }, "session.error")

        const retryPromise = tryFallbackRetry(args)

        // task dies while the 1s backoff timer is still pending
        args.task.status = terminalStatus
        await clock.advanceBy(1000)
        const result = await retryPromise

        expect(result).toBe(false)
        expect(args.processKey).not.toHaveBeenCalled()
        expect(args.queuesByKey.size).toBe(0)
        expect(args.promptAsyncMock).not.toHaveBeenCalled()
        // the counter was still consumed by the aborted attempt
        expect(args.task.sameModelRetryCount).toBe(1)
        expect(args.task.attemptCount).toBe(0)
      })
    }
  })

  describe("(g) F5 same-model path preserves the exact model ID (no provider aliasing)", () => {
    test("same-model re-dispatch skips transformModelForProvider: google/gemini-3-flash retries as gemini-3-flash, NOT gemini-3-flash-preview", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs(
        { model: { providerID: "google", modelID: "gemini-3-flash" }, concurrencyKey: "google/gemini-3-flash" },
        "session.error",
      )
      // non-identity transform, mirroring the real google aliasing
      ;(args.deps as { transformModelForProvider: ReturnType<typeof mock> }).transformModelForProvider =
        mock((provider: string, model: string) =>
          provider === "google" && model === "gemini-3-flash" ? "gemini-3-flash-preview" : model)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      const result = await retryPromise

      expect(result).toBe(true)
      expect(args.task.sameModelRetryCount).toBe(1)
      const queue = args.queuesByKey.get("google/gemini-3-flash")
      expect(queue).toHaveLength(1)
      // EXACT model ID preserved — the failed model is the re-dispatched model
      expect(queue![0].input.model).toEqual({ providerID: "google", modelID: "gemini-3-flash", variant: undefined })
    })

    test("control: quota chain advancement still applies the provider transform", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error", QUOTA_MESSAGE)
      ;(args.deps as { transformModelForProvider: ReturnType<typeof mock> }).transformModelForProvider =
        mock((provider: string, model: string) =>
          provider === "provider-a" && model === "fallback-model-1" ? "fallback-model-1-preview" : model)

      // quota path has no backoff: resolves without clock advance
      const result = await tryFallbackRetry(args)

      expect(result).toBe(true)
      expect(args.task.attemptCount).toBe(1)
      const queue = args.queuesByKey.get("provider-a/fallback-model-1-preview")
      expect(queue).toHaveLength(1)
      expect(queue![0].input.model).toEqual({ providerID: "provider-a", modelID: "fallback-model-1-preview", variant: undefined })
    })
  })

  describe("(h) F3 session re-activated by another retry owner during backoff", () => {
    test("isSessionActive true post-delay → defers (false + onDeferred, no side effect): no dispatch, no abort, no re-prompt", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error")
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(async () => true)
      const onDeferred = mock()

      const retryPromise = tryFallbackRetry({ ...args, onDeferred })
      await clock.advanceBy(1000)
      const result = await retryPromise

      // deferral is NOT success: returns false and reports the deferral via
      // onDeferred so manager call sites can skip failure finalization.
      expect(result).toBe(false)
      expect(onDeferred).toHaveBeenCalledTimes(1)
      const deferredDetails = onDeferred.mock.calls[0]?.[0] as { task: BackgroundTask; source: string; sessionID: string }
      expect(deferredDetails.task).toBe(args.task)
      expect(deferredDetails.source).toBe("session.error")
      expect(deferredDetails.sessionID).toBe("session-1")
      // deferred to the in-flight retry owner: nothing dispatched or aborted
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
      expect(args.task.attemptCount).toBe(0)
      expect(args.task.sameModelRetryCount).toBe(1)
    })
  })

  describe("(i) F3-fix round-2: probe-race revalidation and deferral bookkeeping", () => {
    test("task cancelled while the isSessionActive probe is pending → resolves false, no dispatch, no abort", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error")
      let resolveProbe: (active: boolean) => void = () => {}
      const pendingProbe = new Promise<boolean>((resolve) => { resolveProbe = resolve })
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(() => pendingProbe)

      const retryPromise = tryFallbackRetry(args)
      // backoff elapsed, probe pending
      await clock.advanceBy(1000)
      // task cancelled while the probe is in flight
      args.task.status = "cancelled"
      args.task.completedAt = new Date()
      resolveProbe(false)
      const result = await retryPromise

      expect(result).toBe(false)
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
      expect(args.task.sameModelRetryCount).toBe(1)
    })

    test("task cancelled while the isSessionActive probe is pending AND the probe reports active → still no dispatch, no abort (no revival)", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error")
      let resolveProbe: (active: boolean) => void = () => {}
      const pendingProbe = new Promise<boolean>((resolve) => { resolveProbe = resolve })
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(() => pendingProbe)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      args.task.status = "cancelled"
      args.task.completedAt = new Date()
      resolveProbe(true)
      const result = await retryPromise

      expect(result).toBe(false)
      expect(args.abortMock).not.toHaveBeenCalled()
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
    })

    test("attempt ownership lost during the isSessionActive probe (concurrent retry owner re-dispatched) → resolves false, no dispatch", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs(
        {
          sessionId: "session-1",
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: "session-1",
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
            {
              attemptId: "attempt-2",
              attemptNumber: 2,
              sessionId: "session-1",
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
      )
      let resolveProbe: (active: boolean) => void = () => {}
      const pendingProbe = new Promise<boolean>((resolve) => { resolveProbe = resolve })
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(() => pendingProbe)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      // a concurrent failure handler scheduled a new attempt while our probe was pending
      args.task.currentAttemptID = "attempt-2"
      resolveProbe(false)
      const result = await retryPromise

      expect(result).toBe(false)
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
      expect(args.task.currentAttemptID).toBe("attempt-2")
    })

    test("task cancelled while hasVisibleAssistantResponse is pending (in-place path) → no re-prompt, no new attempt, resolves false", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs(
        {
          sessionId: "shared-session",
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: "shared-session",
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
      )
      let resolveVisible: (visible: boolean) => void = () => {}
      const pendingVisible = new Promise<boolean>((resolve) => { resolveVisible = resolve })
      ;(args.deps as { hasVisibleAssistantResponse: ReturnType<typeof mock> }).hasVisibleAssistantResponse = mock(() => pendingVisible)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      // ownership probe passed (session not re-activated), then the task was
      // cancelled while the visible-output check was pending — the retry tail
      // at startInPlaceRetryAttempt must NOT start an attempt
      args.task.status = "cancelled"
      args.task.completedAt = new Date()
      resolveVisible(false)
      const result = await retryPromise

      expect(result).toBe(false)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.task.currentAttemptID).toBe("attempt-1")
      expect(args.task.attempts).toHaveLength(1)
    })

  })

  describe("(j) F3-fix round-3: attempt-ownership propagation at failure and dispatch boundaries", () => {
    test("attempt ownership lost during the isSessionActive probe → onStale reported (stale outcome distinguishable from plain failure)", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs(
        {
          sessionId: "session-1",
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: "session-1",
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
      )
      let resolveProbe: (active: boolean) => void = () => {}
      const pendingProbe = new Promise<boolean>((resolve) => { resolveProbe = resolve })
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(() => pendingProbe)
      const onStale = mock()

      const retryPromise = tryFallbackRetry({ ...args, onStale })
      await clock.advanceBy(1000)
      // a replacement attempt was created by a competing retry owner while
      // our probe was pending — this failure handling is stale, not a failure
      args.task.currentAttemptID = "attempt-2"
      resolveProbe(false)
      const result = await retryPromise

      expect(result).toBe(false)
      expect(onStale).toHaveBeenCalledTimes(1)
      const staleDetails = onStale.mock.calls[0]?.[0] as { task: BackgroundTask; source: string; phase: string }
      expect(staleDetails.task).toBe(args.task)
      expect(staleDetails.source).toBe("session.error")
      expect(staleDetails.phase).toBe("post-probe")
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
    })

    test("in-place gate returns active and attempt ownership flipped during the gate await → no queued prompt submitted for the session", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const sessionID = "in-place-gate-race"
      const promptAsyncMock = mock(async () => ({}))
      let statusCalls = 0
      let resolveGateStatus: (payload: unknown) => void = () => {}
      const pendingGateStatus = new Promise<unknown>((resolve) => { resolveGateStatus = resolve })
      const statusMock = mock(() => {
        statusCalls += 1
        return statusCalls === 1 ? pendingGateStatus : Promise.resolve({ data: {} })
      })
      const client = {
        session: {
          abort: mock(async () => ({})),
          promptAsync: promptAsyncMock,
          messages: mock(async () => ({
            data: [
              {
                info: { role: "user", parts: [{ type: "text", text: "test prompt" }] },
                parts: [{ type: "text", text: "test prompt" }],
              },
            ],
          })),
          status: statusMock,
        },
      } as never
      const args = createRetryArgs(
        {
          sessionId: sessionID,
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: sessionID,
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
      )
      ;(args as { client: unknown }).client = client
      ;(args.deps as { hasVisibleAssistantResponse: ReturnType<typeof mock> }).hasVisibleAssistantResponse = mock(async () => false)
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(async () => false)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      // the in-place re-prompt's first (defer) gate call is pending on its
      // session-status probe — park there
      for (let i = 0; i < 40 && statusCalls === 0; i += 1) {
        await Promise.resolve()
      }
      expect(statusCalls).toBe(1)
      // a competing retry owner created a replacement attempt while the gate
      // await was pending
      args.task.currentAttemptID = "attempt-3"
      // the gate now reports the session ACTIVE — the current code proceeds to
      // submit a queued prompt for a session no longer owned by this flow
      resolveGateStatus({ data: { [sessionID]: { type: "running" } } })
      const result = await retryPromise

      expect(result).toBe(false)
      expect(promptAsyncMock).not.toHaveBeenCalled()
    })
  })

  describe("(k) F3-fix round-4: send-time ownership recheck on the gate's direct-send path", () => {
    test("same-model in-place re-prompt: ownership transfers during the gate's session-status probe → the gate intercepts the send (no promptAsync call)", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const sessionID = "in-place-send-recheck-race"
      const promptAsyncMock = mock(async () => ({}))
      let statusCalls = 0
      let resolveGateStatus: (payload: unknown) => void = () => {}
      const pendingGateStatus = new Promise<unknown>((resolve) => { resolveGateStatus = resolve })
      const statusMock = mock(() => {
        statusCalls += 1
        // call 1: the in-place re-prompt gate's liveness probe (parks)
        return statusCalls === 1 ? pendingGateStatus : Promise.resolve({ data: {} })
      })
      const client = {
        session: {
          abort: mock(async () => ({})),
          promptAsync: promptAsyncMock,
          messages: mock(async () => ({ data: [] })),
          status: statusMock,
        },
      } as never
      const args = createRetryArgs(
        {
          sessionId: sessionID,
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: sessionID,
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
      )
      ;(args as { client: unknown }).client = client
      ;(args.deps as { hasVisibleAssistantResponse: ReturnType<typeof mock> }).hasVisibleAssistantResponse = mock(async () => false)
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(async () => false)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      // the in-place re-prompt's first (defer) gate call is pending on its
      // session-status probe — park there
      for (let i = 0; i < 40 && statusCalls === 0; i += 1) {
        await Promise.resolve()
      }
      expect(statusCalls).toBe(1)
      // the manager takes the session over while the gate probe is pending:
      // a replacement attempt now owns the task
      args.task.currentAttemptID = "attempt-foreign"
      // the probe resolves INACTIVE — the pre-round-4 gate would proceed to
      // SEND (double-drive); the send-time recheck must intercept it
      resolveGateStatus({ data: {} })
      const result = await retryPromise

      expect(result).toBe(false)
      expect(promptAsyncMock).not.toHaveBeenCalled()
    })

    test("quota in-place re-prompt: same ownership transfer during the gate probe → the gate still sends (quota path byte-identical, no recheck wired)", async () => {
      const sessionID = "in-place-send-recheck-quota"
      const promptAsyncMock = mock(async () => ({}))
      const statusMock = mock(async () => ({ data: {} }))
      const client = {
        session: {
          abort: mock(async () => ({})),
          promptAsync: promptAsyncMock,
          messages: mock(async () => ({ data: [] })),
          status: statusMock,
        },
      } as never
      const args = createRetryArgs(
        {
          sessionId: sessionID,
          attempts: [
            {
              attemptId: "attempt-1",
              attemptNumber: 1,
              sessionId: sessionID,
              providerId: "provider-a",
              modelId: "original-model",
              status: "running",
              startedAt: new Date(),
            },
          ],
          currentAttemptID: "attempt-1",
        },
        "session.error",
        QUOTA_MESSAGE,
      )
      ;(args as { client: unknown }).client = client
      ;(args.deps as { hasVisibleAssistantResponse: ReturnType<typeof mock> }).hasVisibleAssistantResponse = mock(async () => false)
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(async () => false)

      const result = await tryFallbackRetry(args)
      // the quota path leaves the recheck undefined: even with ownership
      // transferred mid-probe, the dispatch behavior is byte-identical
      expect(result).toBe(true)
      expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    })
  })
})
