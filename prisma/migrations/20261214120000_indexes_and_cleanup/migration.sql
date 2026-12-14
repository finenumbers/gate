-- Align Account.issuer default and optimize retention/deletion indexes.

ALTER TABLE "account" ALTER COLUMN "issuer" SET DEFAULT 'local:credential';

DROP INDEX IF EXISTS "peer_hourly_sample_peerId_hourStart_idx";

CREATE INDEX IF NOT EXISTS "peer_hourly_sample_hourStart_idx"
  ON "peer_hourly_sample"("hourStart");

CREATE INDEX IF NOT EXISTS "ip_geo_cache_lookedUpAt_idx"
  ON "ip_geo_cache"("lookedUpAt");

CREATE INDEX IF NOT EXISTS "audit_event_entityType_entityId_idx"
  ON "audit_event"("entityType", "entityId");
