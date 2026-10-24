import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { WakeJournal } from "./wake-journal"

type NotifierClient = ConstructorParameters<typeof ParentWakeNotifier>[0]["client"]

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "omo-wake-write-ahead-"))
  roots.push(directory)
  return directory
}

function createNotifier(directory: string): ParentWakeNotifier {
  const client = {
    session: {
      messages: async () => ({ data: [] }),
      status: async () => ({ data: {} }),
      promptAsync: async () => ({ data: {} }),
    },
  } as unknown as NotifierClient
  return new ParentWakeNotifier(
    {
      client,
      directory,
      enqueueNotificationForParent: async (_sessionID, operation) => {
        await operation()
      },
    },
    {
      pendingRetryMs: 1_000,
      acceptedMessageSkewMs: 100,
      toolCallDeferMaxMs: 5_000,
      failureRequeueWindowMs: 1,
      userMessageInProgressWindowMs: 0,
    },
  )
}

// Seeds a queued-only journal entry with a fake clock. The age is chosen
// relative to the notifier's real-clock watchdog: "fresh" (left untouched),
// "stale" (replay armed), or "expired" (dead-lettered).
function seedQueuedWake(
  directory: string,
  sessionID: string,
  age: "fresh" | "stale" | "expired" = "fresh",
): { wakeID: string } {
  const now = Date.now()
  const at = age === "fresh" ? now : age === "stale" ? now - 11 * 60_000 : 0
  const journal = new WakeJournal(directory, { now: () => at, pid: 1 })
  const entry = journal.queue({ sessionID, notificationText: "wake", promptContext: {}, shouldReply: true })
  return { wakeID: entry.wakeID }
}

describe("ParentWakeNotifier write-ahead journaling", () => {
  test("#given a write-ahead journaled wake #when queuePendingParentWake runs #then the entry is adopted, not duplicated", () => {
    // given
    const sessionID = "write-ahead-adopted"
    const directory = createDirectory()
    const notifier = createNotifier(directory)

    try {
      // when
      notifier.journalPendingParentWake(sessionID, "task done", { agent: "Sisyphus" }, true)
      const afterJournal = new WakeJournal(directory).list()
      notifier.queuePendingParentWake(sessionID, "task done", { agent: "Sisyphus" }, true, 0)

      // then
      const entries = new WakeJournal(directory).list()
      expect(afterJournal).toHaveLength(1)
      expect(entries).toHaveLength(1)
      expect(entries[0]?.wakeID).toBe(afterJournal[0]?.wakeID)
      expect(entries[0]?.state).toBe("queued")
      const pending = notifier.getPendingParentWakes().get(sessionID)
      expect(pending?.wakeID).toBe(afterJournal[0]?.wakeID)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given two write-ahead journals for the same parent #when each queues #then one entry is merged, not duplicated", () => {
    // given
    const sessionID = "write-ahead-merged"
    const directory = createDirectory()
    const notifier = createNotifier(directory)

    try {
      // when
      notifier.journalPendingParentWake(sessionID, "task A done", {}, true)
      notifier.journalPendingParentWake(sessionID, "task B done", {}, true)

      // then
      const entries = new WakeJournal(directory).list()
      expect(entries).toHaveLength(1)
      expect(entries[0]?.notificationText).toBe("task B done")
    } finally {
      notifier.shutdown()
    }
  })

  test("#given an orphaned write-ahead entry (flow died before queueing) #when a fresh instance startup-sweeps #then the wake is replay-armed", async () => {
    // given
    const sessionID = "write-ahead-orphan-replayed"
    const directory = createDirectory()
    const lost = createNotifier(directory)
    lost.journalPendingParentWake(sessionID, "task done", {}, true)
    // The original instance dies without ever calling queuePendingParentWake.
    lost.shutdown()

    const notifier = createNotifier(directory)

    try {
      // when
      await notifier.startupSweep()

      // then
      expect(notifier.getPendingParentWakes().has(sessionID)).toBe(true)
      const entry = new WakeJournal(directory).list().find((candidate) => candidate.sessionID === sessionID)
      expect(entry?.state).toBe("queued")
    } finally {
      notifier.shutdown()
      releaseAllPromptAsyncReservationsForTesting()
    }
  })

  test("#given an orphaned queued wake younger than the watchdog interval #when the watchdog runs #then the entry is left untouched", async () => {
    // given
    const sessionID = "queued-young-untouched"
    const directory = createDirectory()
    const { wakeID } = seedQueuedWake(directory, sessionID, "fresh")
    const notifier = createNotifier(directory)

    try {
      // when
      await (notifier as unknown as { runWatchdog: () => Promise<void> }).runWatchdog()

      // then
      const entry = new WakeJournal(directory).read(wakeID)
      expect(entry?.state).toBe("queued")
      expect(entry?.attemptCount).toBe(0)
      expect(notifier.getPendingParentWakes().has(sessionID)).toBe(false)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given an orphaned queued wake past the watchdog interval but within the deadline #when the watchdog runs #then the wake is replay-armed", async () => {
    // given
    const sessionID = "queued-stale-replayed"
    const directory = createDirectory()
    const { wakeID } = seedQueuedWake(directory, sessionID, "stale")
    const notifier = createNotifier(directory)

    try {
      // when
      await (notifier as unknown as { runWatchdog: () => Promise<void> }).runWatchdog()

      // then
      expect(notifier.getPendingParentWakes().has(sessionID)).toBe(true)
      const entry = new WakeJournal(directory).read(wakeID)
      expect(entry?.state).toBe("queued")
      expect(entry?.attemptCount).toBe(0)
    } finally {
      notifier.shutdown()
      releaseAllPromptAsyncReservationsForTesting()
    }
  })

  test("#given an orphaned queued wake past the wake deadline #when the watchdog runs #then the wake expires to dead-letter (never frozen)", async () => {
    // given
    const sessionID = "queued-expired-dead-letter"
    const directory = createDirectory()
    const { wakeID } = seedQueuedWake(directory, sessionID, "expired")
    const notifier = createNotifier(directory)

    try {
      // when — the seeded entry's queued timestamp is far past the
      // 30-minute WAKE_DEADLINE_MS relative to the real-clock watchdog.
      await (notifier as unknown as { runWatchdog: () => Promise<void> }).runWatchdog()

      // then
      expect(notifier.getPendingParentWakes().has(sessionID)).toBe(false)
      const entry = new WakeJournal(directory).read(wakeID)
      expect(entry?.state).toBe("dead-letter")
      expect(entry?.lastError).toContain("deadline")
    } finally {
      notifier.shutdown()
    }
  })
})
