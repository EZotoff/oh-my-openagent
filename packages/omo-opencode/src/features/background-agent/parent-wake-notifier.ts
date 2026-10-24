import { log } from "../../shared"
import { settleAfterSessionIdle } from "../../hooks/shared/session-idle-settle"
import type { ParentWakePromptContext, PendingParentWake } from "./parent-wake-dedupe"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { ParentWakeFlushRunner } from "./parent-wake-flush-runner"
import { ParentWakePendingQueue } from "./parent-wake-pending-queue"
import type { ToolWaitDeferralDecision } from "./parent-wake-session-history"
import { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeNotifierDeps, ParentWakeNotifierOptions } from "./parent-wake-notifier-types"
import {
  WakeJournal,
  CLAIM_TTL_MS,
  WAKE_DEADLINE_MS,
  WAKE_WATCHDOG_INTERVAL_MS,
  type WakeEntry,
} from "./wake-journal"

export type { ParentWakePromptContext, PendingParentWake } from "./parent-wake-dedupe"

export class ParentWakeNotifier {
  private readonly pendingQueue: ParentWakePendingQueue
  private readonly dispatchedTracker: ParentWakeDispatchedTracker
  private readonly sessionInspector: ParentWakeSessionInspector
  private readonly flushRunner: ParentWakeFlushRunner
  private readonly wakeJournal: WakeJournal
  private readonly watchdogTimer: ReturnType<typeof setInterval>
  private readonly onPendingWakeRequeued?: (sessionID: string) => void
  // Write-ahead journal entries awaiting adoption by queuePendingParentWake.
  // Keyed by parent session ID; deleted on adoption. An entry left here by an
  // orphaned notification flow is still durable on disk and is recovered by
  // startupSweep / the watchdog queued-state branch (replay-or-expire).
  private readonly earlyJournalWakes = new Map<string, WakeEntry>()

  constructor(
    deps: ParentWakeNotifierDeps,
    options: ParentWakeNotifierOptions,
  ) {
    this.onPendingWakeRequeued = deps.onPendingWakeRequeued
    this.wakeJournal = new WakeJournal(deps.directory)
    this.pendingQueue = new ParentWakePendingQueue({
      pendingRetryMs: options.pendingRetryMs,
      enqueueNotificationForParent: deps.enqueueNotificationForParent,
    })
    this.dispatchedTracker = new ParentWakeDispatchedTracker({
      failureRequeueWindowMs: options.failureRequeueWindowMs,
      onFailureRequeueWindowElapsed: (sessionID, wake) => {
        void this.observeParentSessionOutput(sessionID).finally(() => {
          this.dispatchedTracker.clearWake(sessionID)
        }).catch((error: unknown) => {
          log("[background-agent] Failed to inspect dispatched wake output:", { sessionID, error, wake })
        })
      },
    })
    this.sessionInspector = new ParentWakeSessionInspector(deps.client, {
      directory: deps.directory,
      acceptedMessageSkewMs: options.acceptedMessageSkewMs,
      toolCallDeferMaxMs: options.toolCallDeferMaxMs,
      userMessageInProgressWindowMs: options.userMessageInProgressWindowMs,
      parentSessionActivityInProgressWindowMs: options.parentSessionActivityInProgressWindowMs,
    })
    this.flushRunner = new ParentWakeFlushRunner({
      notifierDeps: deps,
      pendingQueue: this.pendingQueue,
      dispatchedTracker: this.dispatchedTracker,
      sessionInspector: this.sessionInspector,
      wakeJournal: this.wakeJournal,
      onDeadLetter: (wakeID, reason) => this.reportDeadLetter(wakeID, reason),
    })
    this.watchdogTimer = setInterval(() => {
      void this.runWatchdog().catch((error: unknown) => {
        log("[background-agent] Wake journal watchdog failed:", { error })
      })
    }, WAKE_WATCHDOG_INTERVAL_MS)
    this.watchdogTimer.unref?.()
  }

  getPendingParentWakes(): Map<string, PendingParentWake> {
    return this.pendingQueue.getWakes()
  }

  getPendingParentWakeTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return this.pendingQueue.getTimers()
  }

  getDispatchedParentWakes(): Map<string, PendingParentWake> {
    return this.dispatchedTracker.getWakes()
  }

  getDispatchedParentWakeTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return this.dispatchedTracker.getTimers()
  }

  hasInFlightParentWakeDispatch(sessionID: string): boolean {
    return this.dispatchedTracker.hasInFlight(sessionID)
  }

  reserveNotificationPreparation(sessionID: string): void {
    this.dispatchedTracker.reserveNotificationPreparation(sessionID)
  }

  releaseNotificationPreparation(sessionID: string): void {
    this.dispatchedTracker.releaseNotificationPreparation(sessionID)
  }

  hasNotificationPreparation(sessionID: string): boolean {
    return this.dispatchedTracker.hasNotificationPreparation(sessionID)
  }

  recordParentSessionActivity(sessionID: string): void {
    this.sessionInspector.recordActivity(sessionID)
  }

  // Write-ahead: durably journal the wake BEFORE any await that can orphan the
  // notification flow (session-active probe, per-parent notification queue).
  // No pendingQueue entry and no flush timer are created here — the caller's
  // subsequent queuePendingParentWake adopts this entry (same wakeID, no
  // double-journal). If the flow dies in between, the on-disk entry is
  // recovered by startupSweep or expired by the watchdog queued-state branch.
  journalPendingParentWake(
    sessionID: string,
    notification: string,
    promptContext: ParentWakePromptContext,
    shouldReply: boolean,
  ): void {
    const existing = this.earlyJournalWakes.get(sessionID)
    if (existing && existing.state === "queued") {
      const updated = this.wakeJournal.updateQueued(existing.wakeID, {
        notificationText: notification,
        promptContext,
        shouldReply,
      })
      if (updated) {
        this.earlyJournalWakes.set(sessionID, updated)
        return
      }
      this.earlyJournalWakes.delete(sessionID)
    }
    const entry = this.wakeJournal.queue({ sessionID, notificationText: notification, promptContext, shouldReply })
    this.earlyJournalWakes.set(sessionID, entry)
  }

  queuePendingParentWake(
    sessionID: string,
    notification: string,
    promptContext: ParentWakePromptContext,
    shouldReply: boolean,
    delayMs?: number,
  ): void {
    const earlyEntry = this.earlyJournalWakes.get(sessionID)
    const existingWake = this.pendingQueue.getWake(sessionID)
    if (existingWake) {
      this.pendingQueue.queueWake(sessionID, notification, promptContext, shouldReply, existingWake.wakeID ?? earlyEntry?.wakeID)
      const merged = this.pendingQueue.getWake(sessionID)
      if (merged?.wakeID) {
        this.wakeJournal.updateQueued(merged.wakeID, {
          notificationText: merged.notifications.join("\n\n"),
          promptContext: merged.promptContext,
          shouldReply: merged.shouldReply,
        })
      }
    } else if (earlyEntry && earlyEntry.state === "queued") {
      // Adopt the write-ahead entry: same wakeID, no second journal row.
      this.pendingQueue.queueWake(sessionID, notification, promptContext, shouldReply, earlyEntry.wakeID)
      this.wakeJournal.updateQueued(earlyEntry.wakeID, {
        notificationText: notification,
        promptContext,
        shouldReply,
      })
    } else {
      const entry = this.wakeJournal.queue({ sessionID, notificationText: notification, promptContext, shouldReply })
      this.pendingQueue.queueWake(sessionID, notification, promptContext, shouldReply, entry.wakeID)
    }
    this.earlyJournalWakes.delete(sessionID)
    this.schedulePendingParentWakeFlush(sessionID, delayMs)
  }

  async flushPendingParentWake(sessionID: string): Promise<void> {
    await this.flushRunner.flushPendingParentWake(sessionID)
  }

  clearDispatchedParentWake(sessionID: string): void {
    this.dispatchedTracker.clearWake(sessionID)
  }

  async consumeDispatchedParentWakeOutput(sessionID: string): Promise<void> {
    if (!this.dispatchedTracker.getWake(sessionID)?.wakeID) return
    await this.observeParentSessionOutput(sessionID)
  }

  async observeParentSessionOutput(sessionID: string): Promise<void> {
    const messages = await this.sessionInspector.getMessages(sessionID)
    if (messages) this.wakeJournal.observeMessages(sessionID, messages)
  }

  async startupSweep(): Promise<void> {
    this.wakeJournal.cleanup()
    const now = Date.now()
    for (const entry of this.wakeJournal.list()) {
      if (entry.state === "consumed" || entry.state === "dead-letter") continue
      const messages = await this.sessionInspector.getMessages(entry.sessionID)
      if (messages && this.wakeJournal.observeMessages(entry.sessionID, messages).includes(entry.wakeID)) continue
      if (entry.state === "dispatched-awaiting-output") {
        const dispatchedAt = entry.dispatchedAt ?? now
        if (now - dispatchedAt < WAKE_DEADLINE_MS) continue
        if (!messages || this.wakeJournal.recoveryStatus(entry, messages) !== "replay-eligible") continue
        const outcome = this.wakeJournal.failOrRequeue(entry.wakeID, "startup sweep wake deadline elapsed")
        if (outcome === "dead-letter") this.reportDeadLetter(entry.wakeID, "startup sweep wake deadline elapsed")
        if (outcome === "queued") this.enqueueJournalWake(entry)
        continue
      }
      const claimAge = entry.claimedAt === null ? CLAIM_TTL_MS : now - entry.claimedAt
      if (entry.state === "dispatching" && claimAge < CLAIM_TTL_MS) continue
      if (entry.state === "dispatching" && messages) {
        const recoveryStatus = this.wakeJournal.recoveryStatus(entry, messages)
        if (recoveryStatus === "output-observed") {
          this.wakeJournal.consume(entry.wakeID, "assistant or tool output observed during startup sweep")
          continue
        }
        if (recoveryStatus === "identity-ambiguous") continue
      }
      this.enqueueJournalWake(entry)
    }
  }

  async requeueDispatchedParentWake(sessionID: string, reason: string): Promise<boolean> {
    const wake = this.dispatchedTracker.getWake(sessionID)
    if (!wake) {
      return false
    }

    await settleAfterSessionIdle()

    if (await this.sessionInspector.hasAssistantOrToolOutputAfterDispatchedWake(sessionID, wake)) {
      this.clearDispatchedParentWake(sessionID)
      log("[background-agent] Ignored late parent wake failure after assistant output:", {
        sessionID,
        reason,
      })
      return false
    }

    this.dispatchedTracker.clearWake(sessionID)
    this.requeueWake(sessionID, wake)
    this.schedulePendingParentWakeFlush(sessionID)
    log("[background-agent] Requeued dispatched parent wake after prompt failure:", {
      sessionID,
      reason,
    })
    return true
  }

  requeueDispatchedParentWakeAfterEmptyAssistantTurn(sessionID: string): boolean {
    const wake = this.dispatchedTracker.getWake(sessionID)
    if (!wake) {
      return false
    }

    this.dispatchedTracker.clearWake(sessionID)
    wake.allowEmptyAssistantTurnRetry = true
    this.requeueWake(sessionID, wake)
    this.schedulePendingParentWakeFlush(sessionID, 0)
    log("[background-agent] Requeued dispatched parent wake after empty assistant turn:", { sessionID })
    return true
  }

  schedulePendingParentWakeFlush(sessionID: string, delayMs?: number): void {
    this.flushRunner.schedulePendingParentWakeFlush(sessionID, delayMs)
  }

  clearPendingParentWakeTimer(sessionID: string): void {
    this.flushRunner.clearPendingParentWakeTimer(sessionID)
  }

  shutdown(): void {
    clearInterval(this.watchdogTimer)
    this.pendingQueue.shutdown()
    this.dispatchedTracker.shutdown()
    this.sessionInspector.shutdown()
  }

  private async runWatchdog(): Promise<void> {
    const now = Date.now()
    for (const entry of this.wakeJournal.list()) {
      if (entry.state === "dispatching") {
        const claimAge = entry.claimedAt === null ? CLAIM_TTL_MS : now - entry.claimedAt
        if (claimAge < CLAIM_TTL_MS) continue
        await this.recoverStaleWake(entry, "watchdog found stale dispatching wake")
        continue
      }
      if (entry.state === "queued") {
        // Replay-or-expire for never-dispatched wakes: an orphaned queued
        // entry (lost flush timer, dead notification promise, plugin reload)
        // is either replayed here or terminated visibly — never frozen.
        const firstQueuedAt = entry.history[0]?.at ?? now
        if (now - firstQueuedAt >= WAKE_DEADLINE_MS) {
          const expireReason = "queued wake exceeded deadline without dispatch"
          if (this.wakeJournal.expireQueued(entry.wakeID, expireReason)) {
            this.reportDeadLetter(entry.wakeID, expireReason)
          }
          continue
        }
        const lastQueuedAt = [...entry.history].reverse().find((step) => step.to === "queued")?.at ?? firstQueuedAt
        if (now - lastQueuedAt < WAKE_WATCHDOG_INTERVAL_MS) continue
        const outcome = this.wakeJournal.failOrRequeue(entry.wakeID, "watchdog found orphaned queued wake")
        if (outcome === "dead-letter") this.reportDeadLetter(entry.wakeID, "watchdog retry budget exhausted")
        if (outcome === "queued") this.enqueueJournalWake(entry)
        continue
      }
      if (entry.state !== "dispatched-awaiting-output") continue
      const dispatchedAt = entry.dispatchedAt ?? now
      if (now - dispatchedAt < WAKE_WATCHDOG_INTERVAL_MS) continue
      await this.recoverStaleWake(entry, "watchdog found accepted wake without output")
    }
  }

  // A wake whose output already landed must be consumed, not replayed. A stale
  // `dispatching` claim (crash between claim and prompt accept) has no persisted
  // wake message, so identity-absent is replay-safe there; for an accepted wake
  // only an empty unknown-finish assistant (exact identity) authorizes a retry.
  private async recoverStaleWake(entry: WakeEntry, reason: string): Promise<void> {
    const messages = await this.sessionInspector.getMessages(entry.sessionID)
    if (!messages) return
    const status = this.wakeJournal.recoveryStatus(entry, messages)
    if (status === "output-observed") {
      this.wakeJournal.consume(entry.wakeID, "assistant or tool output observed during watchdog sweep")
      return
    }
    if (status === "identity-ambiguous") return
    if (status === "identity-absent" && entry.state === "dispatched-awaiting-output") return
    const outcome = this.wakeJournal.failOrRequeue(entry.wakeID, reason)
    if (outcome === "dead-letter") this.reportDeadLetter(entry.wakeID, "watchdog retry budget exhausted")
    if (outcome === "queued") this.enqueueJournalWake(entry)
  }

  private enqueueJournalWake(entry: WakeEntry): void {
    this.pendingQueue.requeueWake(entry.sessionID, {
      wakeID: entry.wakeID,
      notifications: [entry.notificationText],
      promptContext: entry.promptContext,
      shouldReply: entry.shouldReply,
      queuedAt: entry.history[0]?.at ?? Date.now(),
    })
    this.schedulePendingParentWakeFlush(entry.sessionID, 0)
  }

  private requeueWake(sessionID: string, latestWake: PendingParentWake): void {
    this.pendingQueue.requeueWake(sessionID, latestWake)
    this.onPendingWakeRequeued?.(sessionID)
  }

  private reportDeadLetter(wakeID: string, reason: string): void {
    const path = this.wakeJournal.pathFor(wakeID)
    log("[background-agent] Parent wake moved to dead-letter:", { wakeID, reason, journalPath: path })
    void this.flushRunner.showDeadLetterToast(path).catch((error: unknown) => {
      log("[background-agent] Failed to show wake dead-letter toast:", { wakeID, journalPath: path, error })
    })
  }

  private async shouldDeferParentWakeForSessionHistory(
    sessionID: string,
    wake: PendingParentWake,
  ): Promise<ToolWaitDeferralDecision> {
    return this.sessionInspector.shouldDeferForHistory(sessionID, wake)
  }
}
