const { PrismaClient } = require("@prisma/client");

const FRESH_SEC = 180;

async function isHealthy(db) {
  await db.$queryRaw`SELECT 1`;
  const lease = await db.pollerLease.findUnique({ where: { id: "default" } });
  const hasLiveLease = Boolean(lease && lease.ownerId && lease.expiresAt.getTime() > Date.now());
  if (!hasLiveLease) {
    return false;
  }
  const servers = await db.server.count();
  if (servers === 0) {
    return true;
  }
  const latest = await db.server.aggregate({
    _max: { lastPollAt: true },
    _min: { createdAt: true },
  });
  const lastPollAt = latest._max.lastPollAt;
  if (!lastPollAt) {
    const oldestCreatedAt = latest._min.createdAt;
    if (!oldestCreatedAt) {
      return true;
    }
    const bootAgeSec = (Date.now() - oldestCreatedAt.getTime()) / 1000;
    return bootAgeSec <= FRESH_SEC;
  }
  const ageSec = (Date.now() - lastPollAt.getTime()) / 1000;
  return ageSec <= FRESH_SEC;
}

async function main() {
  const db = new PrismaClient();
  let ok = false;
  try {
    ok = await isHealthy(db);
  } finally {
    await db.$disconnect().catch(() => {});
  }
  process.exit(ok ? 0 : 1);
}

main().catch(() => {
  process.exit(1);
});
