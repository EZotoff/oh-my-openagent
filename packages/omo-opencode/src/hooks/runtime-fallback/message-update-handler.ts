import type { HookDeps } from "./types"
import type { AutoRetryHelpers } from "./auto-retry"
import { HOOK_NAME } from "./constants"
import { log } from "../../shared/logger"
import { extractStatusCode, extractErrorName, classifyErrorType, isRetryableError, extractAutoRetrySignal, containsErrorContent, getErrorMessage } from "./error-classifier"
import { createFallbackState } from "./fallback-state"
import { getFallbackModelsForSession } from "./fallback-models"
import { resolveFallbackBootstrapModel } from "./fallback-bootstrap-model"
import { dispatchFallbackRetry } from "./fallback-retry-dispatcher"
import { hasVisibleAssistantResponse } from "./visible-assistant-response"
import { subagentSessions, emitSyntheticSessionError } from "../../features/claude-code-session-state"
import { findRunningBackgroundTaskBySessionID } from "../../features/background-agent/task-registry"
import { resolveMessageEventSessionID } from "../../shared/event-session-id"
import { normalizeModelToCanonicalString } from "./normalize-model"

export { hasVisibleAssistantResponse } from "./visible-assistant-response"

export function createMessageUpdateHandler(deps: HookDeps, helpers: AutoRetryHelpers) {
  const { ctx, config, pluginConfig, sessionStates, sessionLastAccess, sessionRetryInFlight, sessionAwaitingFallbackResult, sessionStatusRetryKeys } = deps
  const checkVisibleResponse = hasVisibleAssistantResponse(extractAutoRetrySignal)

  return async (props: Record<string, unknown> | undefined) => {
    const info = props?.info as Record<string, unknown> | undefined
    const sessionID = resolveMessageEventSessionID(props)
    const timeoutEnabled = config.timeout_seconds > 0
    const eventParts = props?.parts as Array<{ type?: string; text?: string }> | undefined
    const infoParts = info?.parts as Array<{ type?: string; text?: string }> | undefined
    const parts = eventParts && eventParts.length > 0 ? eventParts : infoParts
    const retrySignalResult = extractAutoRetrySignal(info)
    const partsText = (parts ?? [])
      .filter((p) => typeof p?.text === "string")
      .map((p) => (p.text ?? "").trim())
      .filter((text) => text.length > 0)
      .join("\n")
    const retrySignalFromParts = partsText
      ? extractAutoRetrySignal({ message: partsText, status: partsText, summary: partsText })?.signal
      : undefined
    const retrySignal = retrySignalResult?.signal ?? retrySignalFromParts
    const errorContentResult = containsErrorContent(parts)
    const error = info?.error ?? 
      (retrySignal && timeoutEnabled ? { name: "ProviderRateLimitError", message: retrySignal } : undefined) ??
      (errorContentResult.hasError ? { name: "MessageContentError", message: errorContentResult.errorMessage || "Message contains error content" } : undefined)
    const role = info?.role as string | undefined
    const model = normalizeModelToCanonicalString(info?.model)

    if (sessionID && role === "assistant" && !error) {
      helpers.clearSameModelRetry?.(sessionID)
      if (!sessionAwaitingFallbackResult.has(sessionID)) {
        return
      }

      const hasVisible = await checkVisibleResponse(ctx, sessionID, info)
      if (!hasVisible) {
        log(`[${HOOK_NAME}] Assistant update observed without visible final response; keeping fallback timeout`, {
          sessionID,
          model,
        })
        return
      }

      sessionAwaitingFallbackResult.delete(sessionID)
      sessionStatusRetryKeys.delete(sessionID)
      helpers.clearSessionFallbackTimeout(sessionID)
      const state = sessionStates.get(sessionID)
      if (state?.pendingFallbackModel) {
        state.pendingFallbackModel = undefined
        state.pendingFallbackPromptMayHaveBeenAccepted = false
      }
      log(`[${HOOK_NAME}] Assistant response observed; cleared fallback timeout`, { sessionID, model })
      return
    }

    if (sessionID && role === "assistant" && error) {
      let state = sessionStates.get(sessionID)
      const errorType = classifyErrorType(error)
      const pendingFallbackModel = state?.pendingFallbackModel
      const wasAwaitingFallbackResult = sessionAwaitingFallbackResult.has(sessionID)
      if (
        wasAwaitingFallbackResult &&
        pendingFallbackModel &&
        !retrySignal &&
        model !== pendingFallbackModel
      ) {
        log(`[${HOOK_NAME}] message.updated fallback skipped - awaiting fallback result`, {
          sessionID,
          pendingFallbackModel,
          model,
        })
        return
      }
      if (wasAwaitingFallbackResult) {
        sessionAwaitingFallbackResult.delete(sessionID)
      }
      if (sessionRetryInFlight.has(sessionID) && !retrySignal) {
        log(`[${HOOK_NAME}] message.updated fallback skipped (retry in flight)`, { sessionID })
        return
      }

      if (
        errorType === "quota_exceeded" &&
        retrySignal &&
        timeoutEnabled &&
        (sessionRetryInFlight.has(sessionID) || wasAwaitingFallbackResult)
      ) {
        log(`[${HOOK_NAME}] Overriding active retry due to provider auto-retry signal`, {
          sessionID,
          model,
        })
        await helpers.abortSessionRequest(sessionID, "message.updated.retry-signal")
        sessionRetryInFlight.delete(sessionID)
      }

      if (retrySignal && timeoutEnabled) {
        log(`[${HOOK_NAME}] Detected provider auto-retry signal`, { sessionID, model })
      }

      if (!retrySignal) {
        helpers.clearSessionFallbackTimeout(sessionID)
      helpers.clearSameModelRetry?.(sessionID)
      }

      log(`[${HOOK_NAME}] message.updated with assistant error`, {
        sessionID,
        model,
        statusCode: extractStatusCode(error, config.retry_on_errors),
        errorName: extractErrorName(error),
        errorType: classifyErrorType(error),
      })

      if (!isRetryableError(error, config.retry_on_errors)) {
        log(`[${HOOK_NAME}] message.updated error not retryable, skipping fallback`, {
          sessionID,
          statusCode: extractStatusCode(error, config.retry_on_errors),
          errorName: extractErrorName(error),
          errorType: classifyErrorType(error),
        })
        return
      }

      const agent = info?.agent as string | undefined
      const resolvedAgent = await helpers.resolveAgentForSessionFromContext(sessionID, agent)
      if (errorType !== "quota_exceeded") {
        // EZ-PATCH: quota-only-fallback-bg — single retry owner. A running
        // background task owns this session's same-model retry (the manager
        // schedules its own bounded-backoff re-dispatch); scheduling the hook's
        // timer here would race two drivers against the same session. The
        // quota path below is NOT affected.
        if (findRunningBackgroundTaskBySessionID(sessionID)) {
          log(`[${HOOK_NAME}] EZ-PATCH: quota-only-fallback-bg — background-managed session, manager owns same-model retry`, { sessionID })
          return
        }
        if (!state) {
          const initialModel = resolveFallbackBootstrapModel({
            sessionID,
            source: "message.updated",
            eventModel: model,
            resolvedAgent,
            pluginConfig,
          })
          if (!initialModel) return
          state = createFallbackState(initialModel)
          sessionStates.set(sessionID, state)
        }
        sessionLastAccess.set(sessionID, Date.now())
        helpers.scheduleSameModelRetry?.(sessionID, state.currentModel, resolvedAgent)
        return
      }
      const fallbackModels = getFallbackModelsForSession(sessionID, resolvedAgent, pluginConfig)

      if (fallbackModels.length === 0) {
        if (
          subagentSessions.has(sessionID) &&
          classifyErrorType(error) === "quota_exceeded"
        ) {
          log(`[${HOOK_NAME}] Aborting subagent on unrecoverable quota error (no fallback configured)`, {
            sessionID,
            model,
          })
          // Fail the owning task FIRST via a synthetic terminal session.error at
          // the manager event boundary: aborting alone loses the quota error
          // (the manager treats the abort-induced MessageAbortedError as
          // transient) and the task hangs holding its concurrency slot. The
          // emitter is registered by the background-agent manager; when absent
          // (no manager wired) behavior is unchanged.
          const errorName = extractErrorName(error)
          const errorMessage = getErrorMessage(error)
          const delivered = emitSyntheticSessionError(sessionID, {
            name: errorName,
            message: errorMessage,
          })
          if (!delivered) {
            log(`[${HOOK_NAME}] No session.error emitter registered; continuing with abort only`, { sessionID })
          }
          await helpers.abortSessionRequest(sessionID, "message.updated.subagent-quota-no-fallback")
        }
        return
      }

      if (!state) {
        const initialModel = resolveFallbackBootstrapModel({
          sessionID,
          source: "message.updated",
          eventModel: model,
          resolvedAgent,
          pluginConfig,
        })

        if (!initialModel) {
          log(`[${HOOK_NAME}] message.updated missing model info, cannot fallback`, {
            sessionID,
            errorName: extractErrorName(error),
            errorType: classifyErrorType(error),
          })
          return
        }

        state = createFallbackState(initialModel)
        sessionStates.set(sessionID, state)
        sessionLastAccess.set(sessionID, Date.now())
      } else {
        sessionLastAccess.set(sessionID, Date.now())

        if (state.pendingFallbackModel) {
          if (retrySignal && timeoutEnabled) {
            log(`[${HOOK_NAME}] Clearing pending fallback due to provider auto-retry signal`, {
              sessionID,
              pendingFallbackModel: state.pendingFallbackModel,
            })
            state.pendingFallbackModel = undefined
            state.pendingFallbackPromptMayHaveBeenAccepted = false
          } else {
            log(`[${HOOK_NAME}] message.updated fallback skipped (pending fallback in progress)`, {
              sessionID,
              pendingFallbackModel: state.pendingFallbackModel,
            })
            return
          }
        }
      }

      await helpers.abortSessionRequest(sessionID, "message.updated.quota-fallback")
      sessionRetryInFlight.delete(sessionID)

    helpers.clearSameModelRetry?.(sessionID)
      await dispatchFallbackRetry(deps, helpers, {
        sessionID,
        state,
        fallbackModels,
        resolvedAgent,
        source: "message.updated",
      })
    }
  }
}
