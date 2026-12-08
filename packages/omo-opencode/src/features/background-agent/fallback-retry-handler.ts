import type { BackgroundTask, LaunchInput } from "./types"
import type { FallbackEntry } from "../../shared/model-requirements"
import type { ConcurrencyManager } from "./concurrency"
import type { OpencodeClient, QueueItem } from "./constants"
import { isProviderExhaustionFallbackEligible } from "@oh-my-opencode/model-core"
import { log, readConnectedProvidersCache, readProviderModelsCache } from "../../shared"
import {
  shouldRetryError,
  getNextFallback,
  hasMoreFallbacks,
  selectFallbackProvider,
} from "../../shared/model-error-classifier"
import { transformModelForProvider } from "../../shared/provider-model-id-transform"
import { abortWithTimeout } from "./abort-with-timeout"
import { ensureCurrentAttempt, scheduleRetryAttempt, startInPlaceRetryAttempt } from "./attempt-lifecycle"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../../shared/prompt-async-gate"
import { isSessionActive, settleAfterSessionIdle } from "../../hooks/shared/session-idle-settle"
import { hasVisibleAssistantResponse } from "../../hooks/runtime-fallback/visible-assistant-response"
import { extractAutoRetrySignal } from "../../hooks/runtime-fallback/error-classifier"
import { getLastUserRetryPayload } from "../../hooks/runtime-fallback/last-user-retry-parts"
import { createInternalAgentContinuationTextPart } from "../../shared/internal-initiator-marker"

export class TeamModeFallbackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TeamModeFallbackError"
  }
}

function canonicalizeModelID(modelID: string): string {
  return modelID.toLowerCase().replace(/\./g, "-")
}

export type FallbackRetryHandlerDeps = {
  log: typeof log
  readProviderModelsCache: typeof readProviderModelsCache
  readConnectedProvidersCache: typeof readConnectedProvidersCache
  shouldRetryError: typeof shouldRetryError
  getNextFallback: typeof getNextFallback
  hasMoreFallbacks: typeof hasMoreFallbacks
  selectFallbackProvider: typeof selectFallbackProvider
  transformModelForProvider: typeof transformModelForProvider
  isProviderExhaustionFallbackEligible: (error: unknown) => boolean
  hasVisibleAssistantResponse: (client: OpencodeClient, directory: string, sessionID: string) => Promise<boolean>
  isSessionActive: typeof isSessionActive
}

const checkVisibleAssistantResponse = hasVisibleAssistantResponse(extractAutoRetrySignal)

const defaultFallbackRetryHandlerDeps: FallbackRetryHandlerDeps = {
  log,
  readProviderModelsCache,
  readConnectedProvidersCache,
  shouldRetryError,
  getNextFallback,
  hasMoreFallbacks,
  selectFallbackProvider,
  transformModelForProvider,
  isProviderExhaustionFallbackEligible,
  hasVisibleAssistantResponse: (client, directory, sessionID) =>
    checkVisibleAssistantResponse({ client, directory }, sessionID, undefined),
  isSessionActive,
}

export async function tryFallbackRetry(args: {
  task: BackgroundTask
  errorInfo: { name?: string; message?: string; statusCode?: number }
  source: string
  concurrencyManager: ConcurrencyManager
  client: OpencodeClient
  directory: string
  idleDeferralTimers: Map<string, ReturnType<typeof setTimeout>>
  queuesByKey: Map<string, QueueItem[]>
  processKey: (key: string) => void
  onRetrying?: (details: {
    task: BackgroundTask
    source: string
    previousSessionID?: string
    failedModel?: string
    failedError?: string
    nextModel: string
    inPlace?: boolean
  }) => void
  // F3-fix round-2 (CRITICAL 2): the same-model ownership probe found the
  // failed session re-activated by another retry owner (native retry / another
  // driver). Deferral has NO side effect: no dispatch, no finalize, and it is
  // NOT reported as success — tryFallbackRetry still returns false, and this
  // callback lets manager call sites skip failure finalization without
  // treating it as a fresh-session retry (no detach, no bootstrap clearing).
  onDeferred?: (details: {
    task: BackgroundTask
    source: string
    sessionID: string
  }) => void
  // F3-fix round-3 (CRITICAL 1): the same-model ownership probe (or any
  // revalidation site) may find a replacement attempt already owning the
  // task — a competing retry owner re-drove it. Plain `false` is
  // indistinguishable from a real failure at manager call sites, whose
  // status-only guard then INTERRUPTS the replacement attempt. This
  // callback marks the outcome as stale: call sites skip failure handling
  // exactly like a deferral.
  onStale?: (details: {
    task: BackgroundTask
    source: string
    phase: string
  }) => void
  // F3-fix round-4 (CRITICAL 1): reports the attempt ID this retry flow
  // currently drives — the task's current attempt at entry, then the retry
  // attempt this flow creates at commit. Manager call sites gate failure
  // cleanup on THAT attempt still owning the task, so a genuine in-place
  // dispatch failure (plain false) does not orphan the running attempt.
  // F3-fix round-7 (CRITICAL): `sameModel` is the retry KIND the committed
  // attempt came from — true only when the same-model (non-quota) path
  // committed it. A quota chain commit reports false so the manager's
  // transient-exit gate keeps legacy quota semantics.
  onOwnedAttempt?: (details: { attemptID: string | undefined; sameModel: boolean }) => void
  deps?: Partial<FallbackRetryHandlerDeps>
}): Promise<boolean> {
  const { task, errorInfo, source, concurrencyManager, client, idleDeferralTimers, queuesByKey, processKey, onRetrying, onDeferred, onStale, onOwnedAttempt } = args
  const deps = { ...defaultFallbackRetryHandlerDeps, ...args.deps }
  const fallbackChain = task.fallbackChain
  const isRetryable = deps.shouldRetryError(errorInfo)
  const isQuotaExhaustion = deps.isProviderExhaustionFallbackEligible(errorInfo)
  const isNonQuotaRetryable = !isQuotaExhaustion && isRetryable

  // F3-fix round-4 (CRITICAL 1): report the attempt identity at entry — the
  // failing attempt this handler took over. Updated at commit points below
  // when ownership transfers to the retry attempt this flow creates.
  onOwnedAttempt?.({ attemptID: task.currentAttemptID, sameModel: false })

  // F3-fix round-2 (CRITICAL 1): every await in the same-model path (backoff,
  // session probes, output checks) can straddle a cancellation or a competing
  // retry owner. Track the attempt that owned the failure when the delay
  // started; revalidate live task status + that ownership after each await,
  // immediately before any mutation or dispatch. Outside the same-model path
  // these checks are vacuous — the quota path stays byte-identical.
  let sameModelRetryPath = false
  let sameModelRetryCommitted = false
  let sameModelOwnerAttemptID: string | undefined
  const sameModelOwnershipValid = (): boolean => {
    if (!sameModelRetryPath) return true
    if (sameModelRetryCommitted) {
      // Post-commit: this flow owns the retry attempt it created; "pending" is
      // the queue-scheduled retry state (startAttempt), "running" the in-place
      // one (startInPlaceRetryAttempt). Only a terminal status or a foreign
      // attempt invalidates ownership.
      return (task.status === "running" || task.status === "pending") && task.currentAttemptID === sameModelOwnerAttemptID
    }
    return task.status === "running" && task.currentAttemptID === sameModelOwnerAttemptID
  }
  const reportStaleSameModelOwnership = (phase: string): false => {
    onStale?.({ task, source, phase })
    deps.log("[background-agent] EZ-PATCH: quota-only-fallback-bg — task lost running state or attempt ownership during same-model retry, skipping re-dispatch", {
      taskId: task.id,
      phase,
      status: task.status,
      currentAttemptID: task.currentAttemptID,
      ownerAttemptID: sameModelOwnerAttemptID,
    })
    return false
  }

  // (1) Native-retry sources: OpenCode core is ALREADY retrying this session on
  // the same model (the retry status IS its signal). Acting here would abort it
  // (the in-place branch below aborts the active session).
  const NATIVE_RETRY_SOURCES = new Set(["session.status", "polling:session.status", "message.updated"])
  // `message.updated` is included because its error info co-fires with the
  // session.status native-retry signal for the same provider failure; the
  // in-place path would abort the live session and kill the native retry.
  // Terminal non-quota failures surface via session.error.
  if (isNonQuotaRetryable && NATIVE_RETRY_SOURCES.has(source)) {
    deps.log("[background-agent] EZ-PATCH: quota-only-fallback-bg — non-quota retryable from native-retry source, leaving native same-model retry in place", {
      taskId: task.id,
      source,
      errorMessage: errorInfo.message?.slice(0, 100),
    })
    return false
  }

  // (2) Non-quota retryable from failure sources (session.error, promptAsync.*):
  // same-model retry with bounded exponential backoff. Falls through to the
  // shared dispatch tail below with the CURRENT model — no chain advancement.
  let sameModelRetry = false
  if (isNonQuotaRetryable && task.model) {
    // F3-fix round-2 (CRITICAL 1): capture the attempt that owns this
    // failure; every later revalidation compares against it (or against the
    // retry attempt this flow creates, once committed).
    sameModelRetryPath = true
    sameModelOwnerAttemptID = task.currentAttemptID
    const sameModelAttempt = task.sameModelRetryCount ?? 0
    const delayMs = Math.min(1000 * 2 ** sameModelAttempt, 120_000)
    task.sameModelRetryCount = sameModelAttempt + 1
    deps.log("[background-agent] EZ-PATCH: quota-only-fallback-bg — same-model retry (no chain advancement)", {
      taskId: task.id,
      source,
      errorMessage: errorInfo.message?.slice(0, 100),
      attempt: sameModelAttempt + 1,
      delayMs,
      model: `${task.model.providerID}/${task.model.modelID}`,
    })
    // NOTE: this await blocks the awaited callers (session.error, promptAsync
    // launch/resume) up to 120s — acceptable, they own the failure handling.
    // message.updated / session.status never reach here (bypass (1) above).
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    // POST-DELAY OWNERSHIP RECHECK (EZ-PATCH: quota-only-fallback-bg): during
    // our backoff the runtime-fallback hook's same-model retry may have
    // re-prompted this child session (its non-quota path has no
    // isTaskManagedSession guard — only the quota path checks it, in
    // fallback-retry-dispatcher.ts). If the failed session is ACTIVE again,
    // another retry owner already restarted it on the same model: aborting /
    // re-dispatching on top of it would kill that in-flight retry
    // (double-drive). Return true — the retry is in flight; the task poller
    // keeps owning the lifecycle via later session events.
    // POST-DELAY REVALIDATION: the task may have been cancelled or completed
    // during the delay — re-check the LIVE task object before dispatching, else
    // we would re-prompt a dead task / abort whatever now owns the session.
    if (task.status !== "running") {
      deps.log("[background-agent] EZ-PATCH: quota-only-fallback-bg — task no longer running after backoff, skipping same-model re-dispatch", {
        taskId: task.id,
        status: task.status,
      })
      return false
    }
    // F3-fix round-2 (CRITICAL 1): extend the stale-ownership guard above —
    // the attempt that owned the failure at delay start must still be the
    // current attempt; a competing retry owner re-dispatching during the
    // backoff changes currentAttemptID.
    if (task.currentAttemptID !== sameModelOwnerAttemptID) {
      // F3-fix round-3 (CRITICAL 1): ownership loss, not a failure — report
      // the stale outcome so manager call sites do not interrupt the
      // replacement attempt that now owns the task.
      onStale?.({ task, source, phase: "post-delay-attempt" })
      deps.log("[background-agent] EZ-PATCH: quota-only-fallback-bg — attempt ownership changed during backoff, skipping same-model re-dispatch", {
        taskId: task.id,
        currentAttemptID: task.currentAttemptID,
        ownerAttemptID: sameModelOwnerAttemptID,
      })
      return false
    }
    if (task.sessionId) {
      const sessionReactivated = await deps.isSessionActive(client, task.sessionId)
      // The probe itself is an await: revalidate before acting on its result.
      if (!sameModelOwnershipValid()) {
        return reportStaleSameModelOwnership("post-probe")
      }
      if (sessionReactivated) {
        deps.log("[background-agent] EZ-PATCH: quota-only-fallback-bg — session re-activated by another retry owner during backoff, deferring to it", {
          taskId: task.id,
          source,
          sessionID: task.sessionId,
        })
        // F3-fix round-2 (CRITICAL 2): deferral is bookkeeping-only — no
        // dispatch, no finalize, no success. Call sites skip failure cleanup
        // via onDeferred and leave the ACTIVE child's bootstrap/subagent
        // registration untouched.
        onDeferred?.({ task, source, sessionID: task.sessionId })
        return false
      }
    }
    sameModelRetry = true
  }

  // (3) Chain advancement: quota exhaustion ONLY.
  const canRetry =
    isQuotaExhaustion &&
    fallbackChain &&
    fallbackChain.length > 0 &&
    deps.hasMoreFallbacks(fallbackChain, task.attemptCount ?? 0)

  if (!canRetry && !sameModelRetry) return false

  const attemptCount = task.attemptCount ?? 0
  const providerModelsCache = deps.readProviderModelsCache()
  const connectedProviders = providerModelsCache?.connected ?? deps.readConnectedProvidersCache()
  const connectedSet = connectedProviders ? new Set(connectedProviders.map(p => p.toLowerCase())) : null

  const isReachable = (entry: FallbackEntry): boolean => {
    if (!connectedSet) return true
    return entry.providers.some((provider) => connectedSet.has(provider.toLowerCase()))
  }

  let selectedAttemptCount = attemptCount
  let nextFallback: FallbackEntry | undefined
  let nextProviderID: string | undefined
  if (sameModelRetry && task.model) {
    // Same-model re-dispatch (EZ-PATCH: quota-only-fallback-bg): feed the shared
    // dispatch tail the CURRENT model — chain position (selectedAttemptCount /
    // task.attemptCount) untouched.
    nextFallback = {
      providers: [task.model.providerID],
      model: task.model.modelID,
      variant: task.model.variant,
    }
    nextProviderID = task.model.providerID
  }
  while (!sameModelRetry && fallbackChain && selectedAttemptCount < fallbackChain.length) {
    const candidate = deps.getNextFallback(fallbackChain, selectedAttemptCount)
    if (!candidate) break
    selectedAttemptCount++
    if (!isReachable(candidate)) {
      deps.log("[background-agent] Skipping unreachable fallback:", {
        taskId: task.id,
        source,
        model: candidate.model,
        providers: candidate.providers,
      })
      continue
    }
    const candidateProviderID = deps.selectFallbackProvider(
      candidate.providers,
      task.model?.providerID,
    )
    const candidateModelID = deps.transformModelForProvider(candidateProviderID, candidate.model)
    const isNoOpFallback =
      !!task.model &&
      candidateProviderID.toLowerCase() === task.model.providerID.toLowerCase() &&
      canonicalizeModelID(candidateModelID) === canonicalizeModelID(task.model.modelID)
    if (isNoOpFallback) {
      deps.log("[background-agent] Skipping no-op fallback:", {
        taskId: task.id,
        source,
        model: candidate.model,
        providers: candidate.providers,
      })
      continue
    }
    nextFallback = candidate
    nextProviderID = candidateProviderID
    break
  }
  if (!nextFallback) return false

  const providerID = nextProviderID ?? deps.selectFallbackProvider(
    nextFallback.providers,
    task.model?.providerID,
  )

  deps.log("[background-agent] Retryable error, attempting fallback:", {
    taskId: task.id,
    source,
    errorName: errorInfo.name,
    errorMessage: errorInfo.message?.slice(0, 100),
    attemptCount: selectedAttemptCount,
    nextModel: `${providerID}/${nextFallback.model}`,
  })

  const previousSessionID = task.sessionId
  const previousModel = task.model

  // EZ-PATCH: quota-only-fallback-bg — the same-model branch must re-dispatch
  // the EXACT model that failed (plan binding: providerID/modelID/variant come
  // straight from task.model). transformModelForProvider is provider aliasing
  // (e.g. google "gemini-3-flash" → "gemini-3-flash-preview"); applying it to a
  // same-model retry would dispatch a different concrete model than the failed
  // attempt. The chain-advancement path keeps the transform (chain entries are
  // provider-agnostic aliases that need it).
  const transformedModelId = sameModelRetry
    ? nextFallback.model
    : deps.transformModelForProvider(providerID, nextFallback.model)
  const nextModel = {
    providerID,
    modelID: transformedModelId,
    variant: nextFallback.variant,
  }

  // In-place fallback (EZ-PATCH: subagent-fallback-inplace): when the failed
  // turn produced NO visible assistant output, re-prompt the SAME child session
  // with the next fallback model instead of creating a fresh session. The
  // fresh-session re-dispatch below survives as the hybrid branch for sessions
  // with visible output (partial work must not be re-sent blindly).
  if (previousSessionID && !(await deps.hasVisibleAssistantResponse(client, args.directory, previousSessionID))) {
    // The visible-output check is an await: revalidate before any in-place
    // mutation below (abort, attempt start, re-prompt).
    if (!sameModelOwnershipValid()) {
      return reportStaleSameModelOwnership("in-place-entry")
    }
    deps.log("[background-agent] EZ-PATCH: subagent-fallback-inplace — re-prompting same session with next fallback model", {
      taskId: task.id,
      source,
      sessionID: previousSessionID,
      nextModel: `${providerID}/${transformedModelId}`,
    })

    // A clean provider rejection (quota/entitlement) already terminated the
    // generation — only abort when the session still has an active turn, and
    // let the abort-induced session.error settle BEFORE the new attempt is
    // created: an async MessageAbortedError landing after the hop would bind
    // to the new (current) attempt via findAttemptBySession and instantly
    // fail it. Never fire-and-forget this abort.
    if (await deps.isSessionActive(client, previousSessionID)) {
      // The session-liveness probe is an await: revalidate before the abort.
      if (!sameModelOwnershipValid()) {
        return reportStaleSameModelOwnership("in-place-pre-abort")
      }
      await abortWithTimeout(client, previousSessionID).catch(() => {})
      await settleAfterSessionIdle()
    }
    // The abort/settle awaits above are the last before the retry attempt is
    // created (task.attemptCount / ensureCurrentAttempt /
    // startInPlaceRetryAttempt below): revalidate immediately before that
    // mutation so the attempt is only started for a task that is still
    // running and still owned by the delay-start attempt.
    if (!sameModelOwnershipValid()) {
      return reportStaleSameModelOwnership("in-place-pre-attempt-start")
    }

    const inPlaceIdleTimer = idleDeferralTimers.get(task.id)
    if (inPlaceIdleTimer) {
      clearTimeout(inPlaceIdleTimer)
      idleDeferralTimers.delete(task.id)
    }

    task.attemptCount = selectedAttemptCount
    const inPlaceFailedAttemptID = ensureCurrentAttempt(task, previousModel).attemptId
    const inPlaceAttempt = inPlaceFailedAttemptID
      ? startInPlaceRetryAttempt(task, inPlaceFailedAttemptID, nextModel, previousSessionID, errorInfo.message)
      : undefined
    if (!inPlaceAttempt) {
      return false
    }
    // Ownership transfers to the retry attempt this flow just created —
    // later revalidations compare against it.
    sameModelOwnerAttemptID = task.currentAttemptID
    sameModelRetryCommitted = true
    // F3-fix round-4 (CRITICAL 1): ownership transferred to the created
    // in-place retry attempt — report it so manager call sites can gate
    // failure cleanup on this attempt.
    onOwnedAttempt?.({ attemptID: task.currentAttemptID, sameModel: sameModelRetry })

    onRetrying?.({
      task,
      source,
      previousSessionID,
      failedModel: previousModel ? `${previousModel.providerID}/${previousModel.modelID}` : undefined,
      failedError: errorInfo.message,
      nextModel: `${providerID}/${transformedModelId}`,
      inPlace: true,
    })

    const messagesResponse = await client.session.messages({
      path: { id: previousSessionID },
      query: { directory: args.directory },
    }).catch(() => undefined)
    const retryPayload = getLastUserRetryPayload(messagesResponse, previousSessionID)
    const retryParts = retryPayload.retryParts.length > 0
      ? retryPayload.retryParts
      : [createInternalAgentContinuationTextPart("continue")]

    const dispatchInPlacePrompt = (queueBehavior?: "defer") => dispatchInternalPrompt({
      mode: "async",
      client,
      sessionID: previousSessionID,
      source: `background-agent:in-place-fallback:${source}`,
      settleMs: 0,
      // The session's stream just died on the provider rejection; the gate's
      // checkToolState would see the dead turn as active forever (same rationale
      // as auto-retry-dispatch).
      checkToolState: false,
      // F3-fix round-4 (CRITICAL 2): same-model re-prompts only — the gate
      // revalidates this flow's attempt ownership immediately before its
      // direct send (the session-status probe await can straddle a takeover).
      // The quota path leaves it unset: dispatch behavior byte-identical.
      ...(sameModelRetry ? { ownershipRecheck: () => sameModelOwnershipValid() } : {}),
      ...(queueBehavior ? { queueBehavior } : {}),
      // The gate's 5s semantic-dedupe hold remembers FAILED prompts; a
      // per-attempt unique key keeps the re-prompt from being swallowed.
      dedupeKey: `inplace-retry-${inPlaceAttempt.attemptId}-${Date.now()}`,
      input: {
        path: { id: previousSessionID },
        body: {
          agent: task.agent,
          model: { providerID, modelID: transformedModelId },
          ...(nextModel.variant ? { variant: nextModel.variant } : {}),
          ...(retryPayload.system ? { system: retryPayload.system } : {}),
          ...(retryPayload.tools ? { tools: retryPayload.tools } : {}),
          parts: retryParts,
        },
        query: { directory: args.directory },
      },
    })

    // The messages fetch above is an await: revalidate before dispatching
    // the re-prompt into the session.
    if (!sameModelOwnershipValid()) {
      return reportStaleSameModelOwnership("in-place-pre-dispatch")
    }
    let inPlaceResult = await dispatchInPlacePrompt("defer")
    if (inPlaceResult.status === "active") {
      // F3-fix round-3 (CRITICAL 2): the gate await above can straddle a
      // cancellation or a competing retry owner's re-dispatch. The branch
      // below submits a QUEUED prompt for this session — revalidate
      // ownership immediately before that queue submission so a cancelled
      // task's session does not receive the queued re-prompt.
      if (!sameModelOwnershipValid()) {
        return reportStaleSameModelOwnership("in-place-pre-active-queue")
      }
      inPlaceResult = await dispatchInPlacePrompt()
    }
    if (inPlaceResult.status === "reserved") {
      // Session still holds a reservation from the just-failed stream (same
      // shape as auto-retry-dispatch): retry with linear backoff until the
      // reservation is released.
      const MAX_RESERVED_RETRIES = 6
      const BASE_DELAY_MS = 500
      for (let attempt = 0; attempt < MAX_RESERVED_RETRIES; attempt++) {
        const delay = BASE_DELAY_MS * (attempt + 1)
        deps.log("[background-agent] Session reserved, retrying in-place dispatch:", {
          taskId: task.id,
          sessionID: previousSessionID,
          delayMs: delay,
        })
        await new Promise((resolve) => setTimeout(resolve, delay))
        // The reserved-retry backoff above is an await: revalidate before
        // re-attempting the dispatch.
        if (!sameModelOwnershipValid()) {
          return reportStaleSameModelOwnership("in-place-reserved-retry")
        }
        inPlaceResult = await dispatchInPlacePrompt("defer")
        if (inPlaceResult.status !== "reserved") break
      }
    }
    if (!isInternalPromptDispatchAccepted(inPlaceResult)) {
      deps.log("[background-agent] In-place fallback dispatch not accepted:", {
        taskId: task.id,
        sessionID: previousSessionID,
        status: inPlaceResult.status,
      })
      return false
    }

    // The in-place path keeps the subagentSessions entry, the task's session
    // binding, and its concurrency slot until terminal routing — no release, no
    // fresh session, no queue push.
    return true
  }

  // The visible-output await earlier (or the ownership probe) is the last
  // await before the fresh-session tail's first mutation (concurrency
  // release below): revalidate.
  if (!sameModelOwnershipValid()) {
    return reportStaleSameModelOwnership("queue-entry")
  }
  if (task.concurrencyKey) {
    concurrencyManager.release(task.concurrencyKey)
    task.concurrencyKey = undefined
  }

  const idleTimer = idleDeferralTimers.get(task.id)
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleDeferralTimers.delete(task.id)
  }
  task.attemptCount = selectedAttemptCount
  const failedAttemptID = ensureCurrentAttempt(task, previousModel).attemptId
  const nextAttempt = failedAttemptID
    ? scheduleRetryAttempt(task, failedAttemptID, nextModel, errorInfo.message)
    : undefined
  if (!nextAttempt) {
    return false
  }
  // Ownership transfers to the retry attempt this flow just scheduled —
  // later revalidations compare against it.
  sameModelOwnerAttemptID = task.currentAttemptID
  sameModelRetryCommitted = true
  // F3-fix round-4 (CRITICAL 1): ownership transferred to the scheduled
  // retry attempt — report it (same contract as the in-place commit above).
  onOwnedAttempt?.({ attemptID: task.currentAttemptID, sameModel: sameModelRetry })

  task.queuedAt = new Date()
  task.retryNotification = {
    previousSessionID,
    failedModel: previousModel ? `${previousModel.providerID}/${previousModel.modelID}` : undefined,
    failedError: errorInfo.message,
    nextModel: `${providerID}/${transformedModelId}`,
  }

  onRetrying?.({
    task,
    source,
    previousSessionID,
    failedModel: task.retryNotification.failedModel,
    failedError: errorInfo.message,
    nextModel: `${providerID}/${transformedModelId}`,
  })

  // Guard: a team-mode task (teamRunId set) MUST carry an onSessionCreated callback so
  // the fallback session gets registered in the team-session registry under the original
  // member slot. Without it the new session would not appear as a team participant and
  // every subsequent team tool call would throw "not in team". Fail with a bounded
  // structured error instead of silently entering that confusing runtime state.
  if (task.teamRunId && !task.onSessionCreated) {
    deps.log("[background-agent] team-mode fallback denied: task has teamRunId but no onSessionCreated; cannot preserve team membership", {
      taskId: task.id,
      teamRunId: task.teamRunId,
    })
    throw new TeamModeFallbackError(
      `team-mode fallback denied: cannot preserve team context for task ${task.id} (teamRunId=${task.teamRunId})`,
    )
  }

  const rawKey = task.model ? `${task.model.providerID}/${task.model.modelID}` : task.agent
  const key = concurrencyManager.getConcurrencyKey(rawKey)
  const queue = queuesByKey.get(key) ?? []
  const retryInput: LaunchInput = {
    description: task.description,
    prompt: task.prompt,
    agent: task.agent,
    parentSessionId: task.parentSessionId,
    parentMessageId: task.parentMessageId,
    parentModel: task.parentModel,
    parentAgent: task.parentAgent,
    parentTools: task.parentTools,
    teamRunId: task.teamRunId,
    model: nextModel,
    fallbackChain: task.fallbackChain,
    skillContent: task.skillContent,
    sessionPermission: task.sessionPermission,
    category: task.category,
    isUnstableAgent: task.isUnstableAgent,
    onSessionCreated: task.onSessionCreated,
  }

  if (previousSessionID) {
    await abortWithTimeout(client, previousSessionID).catch(() => {})
  }
  // The abort above is an await: revalidate immediately before the queue
  // push / processKey dispatch.
  if (!sameModelOwnershipValid()) {
    return reportStaleSameModelOwnership("queue-pre-push")
  }

  queue.push({ task, input: retryInput, attemptID: nextAttempt.attemptId, rawConcurrencyKey: rawKey })
  queuesByKey.set(key, queue)
  processKey(key)
  return true
}
