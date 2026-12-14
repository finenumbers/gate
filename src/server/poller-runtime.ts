const PRUNE_INTERVAL_MS = 3_600_000;

type PollerRuntime = {
  started: boolean;
  ownsLock: boolean;
  epoch: number | null;
  leaseExpiresAtMs: number | null;
  stopping: boolean;
  ownerId: string;
  timer: NodeJS.Timeout | null;
  leaseTimer: NodeJS.Timeout | null;
  tickInFlight: Promise<void> | null;
  lastPruneAtMs: number;
};

function createOwnerId(): string {
  return `poller-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
}

export const pollerRuntime: PollerRuntime = ((globalThis as { __gatePoller?: PollerRuntime }).__gatePoller ??= {
  started: false,
  ownsLock: false,
  epoch: null,
  leaseExpiresAtMs: null,
  stopping: false,
  ownerId: createOwnerId(),
  timer: null,
  leaseTimer: null,
  tickInFlight: null,
  lastPruneAtMs: 0,
});

export function getPollerState() {
  return { started: pollerRuntime.started, ownsLock: pollerRuntime.ownsLock };
}

export function getPollerEpoch(): number | null {
  return pollerRuntime.ownsLock ? pollerRuntime.epoch : null;
}

export function getPollerLeaseExpiresAtMs(): number | null {
  return pollerRuntime.ownsLock ? pollerRuntime.leaseExpiresAtMs : null;
}

export function isPollerStopping(): boolean {
  return pollerRuntime.stopping;
}

export function isPruneDue(lastPruneAtMs: number, nowMs: number): boolean {
  return nowMs - lastPruneAtMs >= PRUNE_INTERVAL_MS;
}

export function shouldEnqueueServerPoll(queueSize: number, queuePending: number): boolean {
  return queueSize + queuePending === 0;
}
