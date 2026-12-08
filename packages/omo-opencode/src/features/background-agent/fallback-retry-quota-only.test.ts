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
    test("isSessionActive true post-delay → defers (true), no dispatch, no abort, no re-prompt", async () => {
      const clock = installRuntimeFallbackTestClock(0)
      const args = createRetryArgs({ sessionId: "session-1" }, "session.error")
      ;(args.deps as { isSessionActive: ReturnType<typeof mock> }).isSessionActive = mock(async () => true)

      const retryPromise = tryFallbackRetry(args)
      await clock.advanceBy(1000)
      const result = await retryPromise

      expect(result).toBe(true)
      // deferred to the in-flight retry owner: nothing dispatched or aborted
      expect(args.processKey).not.toHaveBeenCalled()
      expect(args.queuesByKey.size).toBe(0)
      expect(args.promptAsyncMock).not.toHaveBeenCalled()
      expect(args.abortMock).not.toHaveBeenCalled()
      expect(args.task.attemptCount).toBe(0)
      expect(args.task.sameModelRetryCount).toBe(1)
    })
  })
})
