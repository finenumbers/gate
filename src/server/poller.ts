import { db } from "@/lib/db";
import { getSshSessionRegistry } from "@/lib/ssh/session-registry";
import { POLL_DEADLINE_MS, POLL_INTERVAL_SEC, POLLER_LEASE_TTL_SEC } from "@/server/poll-defaults";
import { isServerPollDue } from "@/server/poll-due";
import { clearAllQueues, pruneQueues, queueFor, waitAllQueuesIdle } from "@/server/poller-queues";
import {
  getPollerEpoch,
  getPollerState,
  isPruneDue,
  pollerRuntime,
  shouldEnqueueServerPoll,
} from "@/server/poller-runtime";
import { syncAwgRoutes } from "@/server/services/awg-client.service";
import { ensureBlockCheckRefresh, stopBlockCheckRefresh } from "@/server/services/block-check.service";
import { pollServer, pruneOldSamples } from "@/server/services/collector.service";
import { warnIfGeoipDisabled } from "@/server/services/geoip.service";
import { ensureAppSettings } from "@/server/services/setup.service";

export { getPollerState };

const LEASE_HEARTBEAT_MS = 15_000;
let leaseInFlight: Promise<boolean> | null = null;

async function ensureLeaseRow(): Promise<void> {
  await db.pollerLease.upsert({
    where: { id: "default" },
    create: { id: "default", ownerId: null, expiresAt: new Date(0), epoch: 0 },
    update: {},
  });
}

async function ensureLease(): Promise<boolean> {
  if (leaseInFlight) {
    return leaseInFlight;
  }
  const run = ensureLeaseUnlocked().finally(() => {
    if (leaseInFlight === run) {
      leaseInFlight = null;
    }
  });
  leaseInFlight = run;
  return run;
}

async function ensureLeaseUnlocked(): Promise<boolean> {
  if (pollerRuntime.stopping) {
    return false;
  }

  await ensureLeaseRow();

  const renewBaseMs = Date.now();
  const renewed = await db.$queryRaw<Array<{ epoch: number; expires_at: Date }>>`
    UPDATE "poller_lease"
    SET "expires_at" = (now() AT TIME ZONE 'UTC') + (${POLLER_LEASE_TTL_SEC} * interval '1 second')
    WHERE id = 'default'
      AND "owner_id" = ${pollerRuntime.ownerId}
      AND "expires_at" >= (now() AT TIME ZONE 'UTC')
    RETURNING epoch, "expires_at"
  `;
  if (renewed[0]) {
    pollerRuntime.ownsLock = true;
    pollerRuntime.epoch = renewed[0].epoch;
    pollerRuntime.leaseExpiresAtMs = renewBaseMs + POLLER_LEASE_TTL_SEC * 1000;
    return true;
  }

  const acquireBaseMs = Date.now();
  const acquired = await db.$queryRaw<Array<{ epoch: number; expires_at: Date }>>`
    UPDATE "poller_lease"
    SET "owner_id" = ${pollerRuntime.ownerId},
        "expires_at" = (now() AT TIME ZONE 'UTC') + (${POLLER_LEASE_TTL_SEC} * interval '1 second'),
        epoch = epoch + 1
    WHERE id = 'default' AND "expires_at" < (now() AT TIME ZONE 'UTC')
    RETURNING epoch, "expires_at"
  `;

  if (acquired[0]) {
    const nextEpoch = acquired[0].epoch;
    if (pollerRuntime.ownsLock && pollerRuntime.epoch !== nextEpoch) {
      getSshSessionRegistry().closeAll();
    }
    if (!pollerRuntime.ownsLock) {
      console.info("[poller] lease acquired");
    }
    pollerRuntime.ownsLock = true;
    pollerRuntime.epoch = nextEpoch;
    pollerRuntime.leaseExpiresAtMs = acquireBaseMs + POLLER_LEASE_TTL_SEC * 1000;
    return true;
  }

  if (pollerRuntime.ownsLock) {
    console.warn("[poller] lease lost, close SSH sessions");
    getSshSessionRegistry().closeAll();
  }
  pollerRuntime.ownsLock = false;
  pollerRuntime.epoch = null;
  pollerRuntime.leaseExpiresAtMs = null;
  return false;
}

function scheduleLeaseHeartbeat() {
  if (pollerRuntime.stopping || !pollerRuntime.started) {
    return;
  }
  pollerRuntime.leaseTimer = setTimeout(() => {
    pollerRuntime.leaseTimer = null;
    if (pollerRuntime.stopping || !pollerRuntime.started) {
      return;
    }
    const work = pollerRuntime.ownsLock
      ? ensureLease().catch((error) => {
          console.error("[poller] lease heartbeat failed", error);
        })
      : Promise.resolve();
    void work.finally(() => {
      scheduleLeaseHeartbeat();
    });
  }, LEASE_HEARTBEAT_MS);
}

async function tick() {
  if (pollerRuntime.stopping) {
    return;
  }
  if (!(await ensureLease())) {
    console.warn("[poller] lease not acquired, skip tick");
    return;
  }

  try {
    await syncAwgRoutes();
  } catch (error) {
    const message = error instanceof Error ? error.message : "ошибка AWG";
    console.error(`[poller] awg sync failed: ${message}`);
  }

  const servers = await db.server.findMany({
    select: { id: true, lastPollAt: true, vpnInstance: { select: { lastSeenAt: true } } },
  });
  const liveIds = servers.map((server) => server.id);
  getSshSessionRegistry().prune(liveIds);
  pruneQueues(liveIds);

  const now = Date.now();
  const epoch = getPollerEpoch();

  for (const server of servers) {
    if (
      !isServerPollDue({
        lastPollAt: server.lastPollAt,
        instanceLastSeenAt: server.vpnInstance?.lastSeenAt,
        nowMs: now,
      })
    ) {
      continue;
    }
    const queue = queueFor(server.id);
    if (!shouldEnqueueServerPoll(queue.size, queue.pending)) {
      continue;
    }
    void queue.add(async () => {
      if (pollerRuntime.stopping || getPollerEpoch() !== epoch) {
        return;
      }
      const current = await db.server.findUnique({
        where: { id: server.id },
        select: { lastPollAt: true, vpnInstance: { select: { lastSeenAt: true } } },
      });
      if (
        !current ||
        !isServerPollDue({
          lastPollAt: current.lastPollAt,
          instanceLastSeenAt: current.vpnInstance?.lastSeenAt,
        })
      ) {
        return;
      }
      try {
        await pollServer(server.id, { deadlineMs: POLL_DEADLINE_MS, epoch });
      } catch (error) {
        const message = error instanceof Error ? error.message : "ошибка опроса";
        console.error(`[poller] poll failed server=${server.id}: ${message}`);
      }
    });
  }

  if (isPruneDue(pollerRuntime.lastPruneAtMs, now)) {
    pollerRuntime.lastPruneAtMs = now;
    await pruneOldSamples();
  }

  void ensureBlockCheckRefresh(now);
}

function runTick(): Promise<void> {
  if (pollerRuntime.tickInFlight) {
    return pollerRuntime.tickInFlight;
  }
  const run = tick()
    .catch((error) => {
      console.error("[poller] tick failed", error);
    })
    .finally(() => {
      if (pollerRuntime.tickInFlight === run) {
        pollerRuntime.tickInFlight = null;
      }
    });
  pollerRuntime.tickInFlight = run;
  return run;
}

function scheduleNextTick() {
  if (pollerRuntime.stopping || !pollerRuntime.started) {
    return;
  }
  pollerRuntime.timer = setTimeout(() => {
    pollerRuntime.timer = null;
    if (pollerRuntime.stopping || !pollerRuntime.started) {
      return;
    }
    void runTick().finally(() => {
      scheduleNextTick();
    });
  }, POLL_INTERVAL_SEC * 1000);
}

export async function startPoller() {
  if (pollerRuntime.started) return;
  pollerRuntime.started = true;
  pollerRuntime.stopping = false;

  try {
    await ensureAppSettings();
    scheduleLeaseHeartbeat();
    console.info("[poller] interval started");
    warnIfGeoipDisabled();
    await runTick();
    scheduleNextTick();
  } catch (error) {
    if (!pollerRuntime.timer) {
      if (pollerRuntime.leaseTimer) {
        clearTimeout(pollerRuntime.leaseTimer);
        pollerRuntime.leaseTimer = null;
      }
      pollerRuntime.started = false;
      console.error("[poller] failed to start", error);
      throw error;
    }
    console.error("[poller] failed to start", error);
  }
}

export async function stopPoller() {
  pollerRuntime.stopping = true;
  if (pollerRuntime.timer) {
    clearTimeout(pollerRuntime.timer);
    pollerRuntime.timer = null;
  }
  if (pollerRuntime.leaseTimer) {
    clearTimeout(pollerRuntime.leaseTimer);
    pollerRuntime.leaseTimer = null;
  }
  await stopBlockCheckRefresh();
  clearAllQueues();
  await Promise.all([
    pollerRuntime.tickInFlight?.catch(() => undefined),
    leaseInFlight?.catch(() => undefined),
    waitAllQueuesIdle(),
  ]);
  if (pollerRuntime.ownsLock) {
    try {
      await db.$executeRaw`
        UPDATE "poller_lease"
        SET "owner_id" = NULL, "expires_at" = TIMESTAMP '1970-01-01 00:00:00'
        WHERE id = 'default' AND "owner_id" = ${pollerRuntime.ownerId}
      `;
    } catch (error) {
      console.error("[poller] lease release failed", error);
    }
  }
  getSshSessionRegistry().closeAll();
  pollerRuntime.started = false;
  pollerRuntime.ownsLock = false;
  pollerRuntime.epoch = null;
  pollerRuntime.leaseExpiresAtMs = null;
  pollerRuntime.tickInFlight = null;
}
