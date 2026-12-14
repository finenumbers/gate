import { Suspense } from "react";

import { InfoblockBody, INFOBLOCK_CHROME } from "@/components/charts/infoblock";
import { WindowTrafficValues } from "@/components/charts/window-traffic";
import { DeletionNotice } from "@/components/servers/deletion-notice";
import { OverviewServerTable, type OverviewServerRow } from "@/components/servers/overview-server-table";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { overviewIcmpText } from "@/lib/latency";
import { serverPollBadge } from "@/lib/presence";
import { activeAwgVersionLabel, formatBytes, formatDbSizeGb, formatInteger } from "@/lib/utils";
import { getDatabaseSizeBytes } from "@/server/services/database.service";
import { listServers, serversTraffic30d, serversTrafficRecent } from "@/server/services/server.service";

export const dynamic = "force-dynamic";

type OverviewServer = Awaited<ReturnType<typeof listServers>>[number];
type DirectionTotals = { rx: bigint; tx: bigint };

function overviewPollBadge(server: OverviewServer) {
  const latest = server.serverSamples[0];
  return serverPollBadge({
    lastPollAt: server.lastPollAt,
    lastSampleAt: latest?.capturedAt,
    lastPollError: server.lastPollError,
    running: Boolean(server.vpnInstance?.running),
    versionLabel: activeAwgVersionLabel(server.vpnInstance?.awgVersion),
  });
}

function sumTrafficMap(totals: Map<string, DirectionTotals>): DirectionTotals {
  let rx = 0n;
  let tx = 0n;
  for (const value of totals.values()) {
    rx += value.rx;
    tx += value.tx;
  }
  return { rx, tx };
}

export default async function OverviewPage() {
  const [servers, databaseSizeBytes] = await Promise.all([listServers(), getDatabaseSizeBytes()]);
  const serverIds = servers.map((server) => server.id);
  const now = Date.now();
  const [trafficRecent, traffic30d] = await Promise.all([
    serversTrafficRecent(serverIds, now),
    serversTraffic30d(serverIds, now),
  ]);
  const activeServers = servers.filter((server) => overviewPollBadge(server).kind === "online").length;
  let total30mRx = 0n;
  let total30mTx = 0n;
  let total24hRx = 0n;
  let total24hTx = 0n;
  for (const recent of trafficRecent.values()) {
    total30mRx += recent["30m"].rx;
    total30mTx += recent["30m"].tx;
    total24hRx += recent["24h"].rx;
    total24hTx += recent["24h"].tx;
  }
  const total30m: DirectionTotals = { rx: total30mRx, tx: total30mTx };
  const total24h: DirectionTotals = { rx: total24hRx, tx: total24hTx };
  const total30d = sumTrafficMap(traffic30d);
  const rows: OverviewServerRow[] = servers.map((server) => {
    const latest = server.serverSamples[0];
    const pollBadge = overviewPollBadge(server);
    const recent = trafficRecent.get(server.id);
    return {
      id: server.id,
      name: server.name,
      host: server.host,
      ip: server.resolvedIps,
      peers: latest
        ? {
            kind: "sample",
            online: latest.onlineCount,
            total: latest.peerCount,
            fresh: pollBadge.kind !== "stale" && pollBadge.kind !== "offline",
          }
        : { kind: "count", total: server.vpnInstance?.peers.length ?? 0 },
      versionLabel: pollBadge.label,
      versionTone: pollBadge.tone,
      traffic30m: recent?.["30m"] ?? { rx: 0n, tx: 0n },
      traffic24h: recent?.["24h"] ?? { rx: 0n, tx: 0n },
      traffic30d: traffic30d.get(server.id) ?? { rx: 0n, tx: 0n },
      icmpText: overviewIcmpText(server.lastIcmpRttMs, server.lastIcmpAt),
      blockStatus: server.lastBlockStatus,
      blockCheckedAt: server.lastBlockCheckedAt,
      tspuVotes: server.lastBlockTspuVotes,
      probeVotes: server.lastBlockProbeVotes,
    };
  });
  const trafficWindows = [
    { label: "За 30 минут", totals: total30m },
    { label: "За 24 часа", totals: total24h },
    { label: "За 30 дней", totals: total30d },
  ] as const;
  return (
    <main className="w-full space-y-8 p-8">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h1 className="text-lg font-semibold tracking-tight">Мониторинг серверов AmneziaVPN</h1>
        <p className="ml-auto text-sm font-bold text-black">Объем БД: {formatDbSizeGb(databaseSizeBytes)}</p>
      </div>

      <Suspense fallback={null}>
        <DeletionNotice />
      </Suspense>

      {servers.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Нет серверов</CardTitle>
            <CardDescription>
              Подключите существующую установку AmneziaWG 3.1. Gate ничего не устанавливает и не меняет на VPN.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <div className={INFOBLOCK_CHROME}>
              <InfoblockBody
                label="Серверы"
                value={`${formatInteger(activeServers)} / ${formatInteger(servers.length)}`}
                caption="активные"
              />
            </div>
            {trafficWindows.map(({ label, totals }) => (
              <div key={label} className={INFOBLOCK_CHROME}>
                <InfoblockBody
                  label={label}
                  value={formatBytes(totals.rx + totals.tx)}
                  caption={<WindowTrafficValues rx={totals.rx} tx={totals.tx} />}
                />
              </div>
            ))}
          </div>
          <OverviewServerTable rows={rows} />
        </>
      )}
    </main>
  );
}
