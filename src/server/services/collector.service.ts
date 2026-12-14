import { Prisma, type AwgVersion } from "@prisma/client";

import {
  awgPollCommand,
  dockerInspectCommand,
  dockerPsAllCommand,
  dockerPsCommand,
  isAllowedContainerName,
  type DockerPrefix,
} from "@/lib/amnezia/commands";
import {
  computeDelta,
  parseContainerStartedAt,
  parseDockerInspect,
  parseDockerPs,
  parsePollOutput,
  selectTargetContainer,
  type ParsedDockerInspect,
  type ParsedPoll,
} from "@/lib/amnezia/parse";
import { isPeerListComplete, planPeerRemovals } from "@/lib/amnezia/peer-sync";
import { probeAwgIcmp } from "@/lib/awg/agent-client";
import { fetchAwgRead, localDockerErrorMessage, type LocalDockerPhase } from "@/lib/docker/agent-client";
import { LOCAL_AWG_CONTAINER } from "@/lib/docker/awg-target";
import { db } from "@/lib/db";
import { resolveHostIps, resolvedIpsWrite, type HostIpResult } from "@/lib/net/host-ip";
import { getIcmpProbeController } from "@/lib/net/icmp-controller";
import { withDeadline, withSshConnection, type SshClient, type SshConnectionConfig, type SshSession } from "@/lib/ssh/client";
import { canCommitPoll, shouldRetrySshPoll } from "@/lib/ssh/errors";
import { getSshSessionRegistry } from "@/lib/ssh/session-registry";
import { isPeerOnline, presenceTransition, previousPresenceOnline } from "@/lib/presence";
import { pushSparkline, sparklinePoint } from "@/lib/sparkline";
import { auditCutoff, POLL_DEADLINE_MS, POLL_INTERVAL_SEC, presenceCutoff, rawSampleCutoff } from "@/server/poll-defaults";
import { getPollerEpoch, getPollerLeaseExpiresAtMs, isPollerStopping } from "@/server/poller-runtime";
import { displayPeerEndpoint } from "@/lib/utils";
import { getServerSecret } from "@/server/services/identity.service";
import { enrichServerPeerEndpoints } from "@/server/services/geoip.service";
import { ensureAppSettings } from "@/server/services/setup.service";

export class CollectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollectorError";
  }
}

function isGoneAfterDelete(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2025" || error.code === "P2003");
}

function endpointHost(endpoint: string | null | undefined): string | null {
  return displayPeerEndpoint(endpoint)?.host ?? null;
}

function snapshotGeo(
  source:
    | {
        endpoint?: string | null;
        endpointCountryName?: string | null;
        endpointCityName?: string | null;
        endpointOrganization?: string | null;
      }
    | null
    | undefined,
  endpoint: string | null | undefined,
) {
  if (!source || endpointHost(source.endpoint) !== endpointHost(endpoint)) {
    return { countryName: null, cityName: null, organization: null };
  }
  return {
    countryName: source.endpointCountryName ?? null,
    cityName: source.endpointCityName ?? null,
    organization: source.endpointOrganization ?? null,
  };
}

async function sshConfigForServer(serverId: string): Promise<SshConnectionConfig & { expectedHostKeyFingerprint?: string | null }> {
  const server = await db.server.findUnique({
    where: { id: serverId },
  });
  if (!server) {
    throw new CollectorError("Сервер не найден");
  }
  if (server.connection === "LOCAL_DOCKER" || !server.sshUsername) {
    throw new CollectorError("У сервера не задан SSH-доступ");
  }
  const secret = await getServerSecret(server.id);
  const viaAwg = server.accessViaAwg;
  let awgConfigHash: string | null = null;
  if (viaAwg) {
    const awg = await db.awgClientConfig.findUnique({ where: { id: "default" } });
    if (!awg) {
      throw new CollectorError("Клиент AmneziaWG не настроен");
    }
    if (awg.applyError) {
      throw new CollectorError(awg.applyError);
    }
    awgConfigHash = awg.configHash;
  }
  return {
    host: server.host,
    port: server.port,
    username: server.sshUsername,
    password: secret.password,
    privateKey: secret.privateKey,
    passphrase: secret.passphrase,
    expectedHostKeyFingerprint: server.sshHostKeyVerified ? server.sshHostKeyFingerprint : null,
    viaAwg,
    awgConfigHash,
  };
}

async function detectDockerPrefix(client: SshClient): Promise<DockerPrefix> {
  const direct = await client.exec(dockerPsCommand("docker"));
  if (direct.code === 0) {
    return "docker";
  }

  const sudoPs = await client.exec(dockerPsCommand("sudo -n docker"));
  if (sudoPs.code === 0) {
    return "sudo -n docker";
  }

  const combined = `${direct.stderr}\n${sudoPs.stderr}`.toLowerCase();
  if (combined.includes("password is required") || combined.includes("a password is required")) {
    throw new CollectorError("Для docker нужен passwordless sudo (sudo -n). Пароль в sudo не передаём");
  }
  if (combined.includes("command not found") || combined.includes("not found")) {
    throw new CollectorError("На хосте не найден Docker. Gate подключается только к уже установленному AmneziaVPN");
  }
  throw new CollectorError("Нет доступа к docker. Нужен root или sudo -n docker");
}

function mapVersion(hint: ParsedPoll["awgVersion"]): AwgVersion {
  if (hint === "V31") return "V31";
  if (hint === "V30") return "V30";
  if (hint === "V2") return "V2";
  return "UNKNOWN";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function readLocalAwg(deadlineMs: number, phase: LocalDockerPhase) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    const read = await fetchAwgRead(controller.signal);
    if (!read.ok) {
      throw new CollectorError(localDockerErrorMessage(read.code, phase));
    }
    if (read.body.containerName !== LOCAL_AWG_CONTAINER || !isAllowedContainerName(read.body.containerName)) {
      throw new CollectorError(localDockerErrorMessage("bad_response", phase));
    }
    const inspect: ParsedDockerInspect = {
      running: read.body.running,
      status: read.body.status,
      startedAt: parseContainerStartedAt(read.body.startedAt),
      restartCount: read.body.restartCount,
      hostListenPort: read.body.hostListenPort,
    };
    if (!inspect.running) {
      throw new CollectorError(localDockerErrorMessage("stopped", phase));
    }
    if (read.body.exitCode !== 0 && !read.body.pollStdout.includes("---GATE:transfer---")) {
      throw new CollectorError("Не удалось прочитать состояние AmneziaWG (только чтение awg show)");
    }
    const parsed = parsePollOutput(read.body.pollStdout);
    if (!parsed.transferOk || !parsed.handshakeOk) {
      throw new CollectorError(
        phase === "onboard"
          ? "Контейнер не отдал селекторы transfer / latest-handshakes. Цифры не выдумываем"
          : "Нет сырых счётчиков transfer / latest-handshakes",
      );
    }
    return {
      parsed,
      inspect,
      containerName: read.body.containerName,
      hostKeyFingerprint: null as string | null,
      peerListComplete: isPeerListComplete(read.body.pollStdout),
    };
  } catch (error) {
    if (error instanceof CollectorError) {
      throw error;
    }
    if (isAbortError(error)) {
      throw new CollectorError(`Опрос AmneziaWG превысил ${deadlineMs} мс`);
    }
    throw new CollectorError("Локальный Docker-агент недоступен");
  } finally {
    clearTimeout(timer);
  }
}

async function finishLocalOnboard(
  serverId: string,
  result: { parsed: ParsedPoll; inspect: ParsedDockerInspect; containerName: string; peerListComplete: boolean },
) {
  await db.server.update({
    where: { id: serverId },
    data: { dockerAccess: "DOCKER", lastPollError: null },
  });
  await persistPoll(serverId, result.containerName, result.parsed, result.inspect, result.peerListComplete, {
    lastPollAt: new Date(),
    lastPollError: null,
  });
  await enrichServerPeerEndpoints(serverId);
}

export async function onboardExistingServer(serverId: string, userId: string | null) {
  const server = await db.server.findUnique({ where: { id: serverId }, select: { connection: true } });
  if (!server) {
    throw new CollectorError("Сервер не найден");
  }
  if (server.connection === "LOCAL_DOCKER") {
    const result = await readLocalAwg(POLL_DEADLINE_MS, "onboard");
    await finishLocalOnboard(serverId, result);
    void userId;
    return;
  }

  const config = await sshConfigForServer(serverId);
  const { result, hostKeyFingerprint } = await withSshConnection(config, async (client) => {
    const prefix = await detectDockerPrefix(client);
    const listed = await client.exec(dockerPsAllCommand(prefix));
    if (listed.code !== 0) {
      throw new CollectorError("Не удалось получить список контейнеров Docker");
    }
    const rows = parseDockerPs(listed.stdout);
    const selected = selectTargetContainer(rows);
    if (!selected.target) {
      if (selected.stoppedTarget) {
        throw new CollectorError(
          "Контейнер amnezia-awg2 найден, но не запущен. Gate его не стартует — поднимите VPN в приложении AmneziaVPN",
        );
      }
      throw new CollectorError("На хосте не найдена работающая установка AmneziaWG (amnezia-awg2)");
    }

    const inspectRaw = await client.exec(dockerInspectCommand(prefix, selected.target.name));
    const inspect = parseDockerInspect(inspectRaw.stdout);
    if (!inspect.running) {
      throw new CollectorError("Контейнер amnezia-awg2 не запущен. Gate его не стартует");
    }

    const poll = await client.exec(awgPollCommand(prefix, selected.target.name));
    if (poll.code !== 0 && !poll.stdout.includes("---GATE:transfer---")) {
      throw new CollectorError("Не удалось прочитать состояние AmneziaWG (только чтение awg show)");
    }
    const parsed = parsePollOutput(poll.stdout);
    if (!parsed.transferOk || !parsed.handshakeOk) {
      throw new CollectorError("Контейнер не отдал селекторы transfer / latest-handshakes. Цифры не выдумываем");
    }

    return {
      prefix,
      parsed,
      inspect,
      containerName: selected.target.name,
      peerListComplete: isPeerListComplete(poll.stdout),
    };
  });

  await db.server.update({
    where: { id: serverId },
    data: {
      dockerAccess: result.prefix === "docker" ? "DOCKER" : "SUDO_N_DOCKER",
      sshHostKeyFingerprint: hostKeyFingerprint ?? undefined,
      sshHostKeyVerified: Boolean(hostKeyFingerprint),
      lastPollError: null,
    },
  });

  await persistPoll(serverId, result.containerName, result.parsed, result.inspect, result.peerListComplete, {
    lastPollAt: new Date(),
    lastPollError: null,
  });
  await enrichServerPeerEndpoints(serverId);
  void userId;
}

function canWritePoll(startedEpoch: number | null): boolean {
  return canCommitPoll({
    stopping: isPollerStopping(),
    startedEpoch,
    currentEpoch: getPollerEpoch(),
    leaseExpiresAtMs: getPollerLeaseExpiresAtMs(),
  });
}

async function readVpnState(client: SshSession, prefix: DockerPrefix, containerName: string) {
  const inspectRaw = await client.exec(dockerInspectCommand(prefix, containerName));
  const inspect = parseDockerInspect(inspectRaw.stdout);
  if (!inspect.running) {
    throw new CollectorError("Контейнер amnezia-awg2 не запущен");
  }
  const poll = await client.exec(awgPollCommand(prefix, containerName));
  const parsed = parsePollOutput(poll.stdout);
  if (!parsed.transferOk || !parsed.handshakeOk) {
    throw new CollectorError("Нет сырых счётчиков transfer / latest-handshakes");
  }
  return { parsed, inspect, containerName, peerListComplete: isPeerListComplete(poll.stdout) };
}

function icmpWriteFields(result: { rttMs: number | null } | null): {
  lastIcmpRttMs?: number | null;
  lastIcmpAt?: Date;
} {
  if (result == null) {
    return {};
  }
  return { lastIcmpRttMs: result.rttMs, lastIcmpAt: new Date() };
}

async function writeResolvedIps(serverId: string, host: string, current: string | null, result: HostIpResult) {
  const data = resolvedIpsWrite(current, result);
  if (!data) {
    return;
  }
  try {
    await db.server.updateMany({
      where: { id: serverId, host },
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "ошибка записи IP";
    console.error(`[collector] resolved ip server=${serverId}: ${message}`);
  }
}

async function pollRemote(
  serverId: string,
  config: SshConnectionConfig,
  prefix: DockerPrefix,
  containerName: string,
  deadlineMs: number,
): Promise<{
  parsed: ParsedPoll;
  inspect: ParsedDockerInspect;
  containerName: string;
  hostKeyFingerprint: string | null;
  peerListComplete: boolean;
}> {
  const registry = getSshSessionRegistry();
  const startedAt = Date.now();
  const remaining = () => Math.max(0, deadlineMs - (Date.now() - startedAt));
  const deadlineMessage = `SSH-опрос превысил ${deadlineMs} мс`;

  const attempt = async (alreadyRetried: boolean) => {
    try {
      const budget = remaining();
      if (budget <= 0) {
        throw new Error(deadlineMessage);
      }
      return await withDeadline(
        (async () => {
          const { client, hostKeyFingerprint } = await registry.acquire(serverId, config);
          const result = await readVpnState(client, prefix, containerName);
          return { ...result, hostKeyFingerprint };
        })(),
        budget,
        () => {
          registry.invalidate(serverId);
        },
        deadlineMessage,
      );
    } catch (error) {
      if (shouldRetrySshPoll(error, alreadyRetried, remaining())) {
        registry.invalidate(serverId);
        return attempt(true);
      }
      if (shouldRetrySshPoll(error, false)) {
        registry.invalidate(serverId);
      }
      throw error;
    }
  };

  return attempt(false);
}

export async function pollServer(serverId: string, options?: { deadlineMs?: number; epoch?: number | null }) {
  const server = await db.server.findUnique({
    where: { id: serverId },
    include: { vpnInstance: true },
  });
  if (!server) {
    return;
  }
  const prefix: DockerPrefix = server.dockerAccess === "SUDO_N_DOCKER" ? "sudo -n docker" : "docker";
  const containerName = server.vpnInstance?.containerName ?? "amnezia-awg2";
  const deadlineMs = options?.deadlineMs ?? POLL_DEADLINE_MS;
  const startedEpoch = options?.epoch === undefined ? getPollerEpoch() : options.epoch;
  const viaAwg = server.connection === "SSH" && server.accessViaAwg;
  const icmpPromise = viaAwg
    ? probeAwgIcmp(server.host).catch(() => null)
    : getIcmpProbeController()
        .probe(server.id, server.host)
        .catch(() => null);
  const ipPromise = resolveHostIps(server.host).catch((): HostIpResult => ({ kind: "unknown" }));

  try {
    const result =
      server.connection === "LOCAL_DOCKER"
        ? await readLocalAwg(deadlineMs, "poll")
        : await pollRemote(serverId, await sshConfigForServer(serverId), prefix, containerName, deadlineMs);
    const icmpResult = await icmpPromise;
    if (!canWritePoll(startedEpoch)) {
      return;
    }

    if (server.connection !== "LOCAL_DOCKER" && result.hostKeyFingerprint && !server.sshHostKeyVerified) {
      await db.server.update({
        where: { id: serverId },
        data: { sshHostKeyFingerprint: result.hostKeyFingerprint, sshHostKeyVerified: true },
      });
    }

    await persistPoll(serverId, result.containerName, result.parsed, result.inspect, result.peerListComplete, {
      lastPollAt: new Date(),
      lastPollError: null,
      ...icmpWriteFields(icmpResult),
    });
    await writeResolvedIps(server.id, server.host, server.resolvedIps, await ipPromise);
    await enrichServerPeerEndpoints(serverId, { canWrite: () => canWritePoll(startedEpoch) });
  } catch (error) {
    if (isGoneAfterDelete(error)) {
      return;
    }
    const stillThere = await db.server.findUnique({
      where: { id: serverId },
      select: { id: true },
    });
    if (!stillThere) {
      return;
    }
    const message = error instanceof Error ? error.message : "Ошибка опроса";
    console.error(`[collector] poll failed server=${serverId}: ${message}`);
    const icmpResult = await icmpPromise;
    if (canWritePoll(startedEpoch)) {
      await db.server.updateMany({
        where: { id: serverId },
        data: { lastPollAt: new Date(), lastPollError: message, ...icmpWriteFields(icmpResult) },
      });
      await writeResolvedIps(server.id, server.host, server.resolvedIps, await ipPromise);
    }
    throw error;
  }
}

async function persistPoll(
  serverId: string,
  containerName: string,
  parsed: ParsedPoll,
  inspect: ParsedDockerInspect,
  peerListComplete: boolean,
  serverUpdate?: Prisma.ServerUpdateInput,
) {
  try {
    await persistPollUnlocked(serverId, containerName, parsed, inspect, peerListComplete, serverUpdate);
  } catch (error) {
    if (isGoneAfterDelete(error)) {
      return;
    }
    throw error;
  }
}

async function persistPollUnlocked(
  serverId: string,
  containerName: string,
  parsed: ParsedPoll,
  inspect: ParsedDockerInspect,
  peerListComplete: boolean,
  serverUpdate?: Prisma.ServerUpdateInput,
) {
  const now = new Date();
  const running = inspect.running;
  const hourStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));

  const removalSummary = await db.$transaction(
    async (tx) => {
      const instance = await tx.vpnInstance.upsert({
        where: { serverId },
        update: {
          containerName,
          interfaceName: parsed.interfaceName ?? "awg0",
          awgVersion: mapVersion(parsed.awgVersion),
          listenPort: parsed.listenPort,
          serverPublicKey: parsed.serverPublicKey,
          hostListenPort: inspect.hostListenPort,
          containerStatus: inspect.status,
          containerStartedAt: inspect.startedAt,
          containerRestartCount: inspect.restartCount,
          running,
          lastSeenAt: now,
        },
        create: {
          serverId,
          containerName,
          interfaceName: parsed.interfaceName ?? "awg0",
          awgVersion: mapVersion(parsed.awgVersion),
          listenPort: parsed.listenPort,
          serverPublicKey: parsed.serverPublicKey,
          hostListenPort: inspect.hostListenPort,
          containerStatus: inspect.status,
          containerStartedAt: inspect.startedAt,
          containerRestartCount: inspect.restartCount,
          running,
          lastSeenAt: now,
        },
      });

      const existing = await tx.peer.findMany({
        where: { vpnInstanceId: instance.id },
        select: {
          id: true,
          publicKey: true,
          status: true,
          endpoint: true,
          endpointCountryName: true,
          endpointCityName: true,
          endpointOrganization: true,
          lastRxBytes: true,
          lastTxBytes: true,
          lastOnline: true,
          sparkline: true,
        },
      });
      const existingByKey = new Map(existing.map((peer) => [peer.publicKey, peer]));
      const peerIds = existing.map((peer) => peer.id);
      const lastEvents = existing.length
        ? await tx.peerPresenceEvent.findMany({
            where: { peerId: { in: peerIds } },
            orderBy: { occurredAt: "desc" },
            distinct: ["peerId"],
            select: { id: true, peerId: true, kind: true, endpoint: true },
          })
        : [];
      const lastEventByPeerId = new Map(lastEvents.map((event) => [event.peerId, event]));
      const seen = new Set<string>();

      let rxDeltaSum = 0n;
      let txDeltaSum = 0n;
      let onlineCount = 0;

      const sampleRows: Prisma.PeerSampleCreateManyInput[] = [];
      const presenceRows: Prisma.PeerPresenceEventCreateManyInput[] = [];
      const hourlyWrites: Array<{ peerId: string; rxDelta: bigint; txDelta: bigint; online: boolean }> = [];
      const presenceBackfills: Array<{
        id: string;
        endpoint: string;
        countryName: string | null;
        cityName: string | null;
        organization: string | null;
      }> = [];

      for (const remote of parsed.peers) {
        seen.add(remote.publicKey);
        const prev = existingByKey.get(remote.publicKey);
        const lastEvent = prev ? lastEventByPeerId.get(prev.id) ?? null : null;

        const rxDelta = computeDelta(remote.rxBytes, prev?.lastRxBytes ?? null);
        const txDelta = computeDelta(remote.txBytes, prev?.lastTxBytes ?? null);
        const online = isPeerOnline({
          capturedAt: now,
          handshakeUnix: remote.handshakeUnix,
          rxDelta,
          txDelta,
        });
        const kind = presenceTransition({
          online,
          previousOnline: previousPresenceOnline({
            lastEventKind: lastEvent?.kind,
            lastSampleOnline: prev?.lastOnline,
          }),
        });

        rxDeltaSum += rxDelta;
        txDeltaSum += txDelta;
        if (online) onlineCount += 1;

        const hostChanged = endpointHost(prev?.endpoint) !== endpointHost(remote.endpoint);
        const eventGeo = snapshotGeo(prev, remote.endpoint);
        const nextSparkline = pushSparkline(prev?.sparkline, sparklinePoint(rxDelta, txDelta));

        const peer = await tx.peer.upsert({
          where: {
            vpnInstanceId_publicKey: { vpnInstanceId: instance.id, publicKey: remote.publicKey },
          },
          update: {
            vpnName: remote.vpnName,
            allowedIps: remote.allowedIps,
            endpoint: remote.endpoint,
            ...(hostChanged
              ? { endpointCountryName: null, endpointCityName: null, endpointOrganization: null }
              : {}),
            status: "ACTIVE",
            lastSeenAt: now,
            removedAt: null,
            lastCapturedAt: now,
            lastRxBytes: remote.rxBytes,
            lastTxBytes: remote.txBytes,
            lastRxDelta: rxDelta,
            lastTxDelta: txDelta,
            lastHandshakeUnix: remote.handshakeUnix,
            lastOnline: online,
            sparkline: nextSparkline,
          },
          create: {
            vpnInstanceId: instance.id,
            publicKey: remote.publicKey,
            vpnName: remote.vpnName,
            allowedIps: remote.allowedIps,
            endpoint: remote.endpoint,
            status: "ACTIVE",
            lastSeenAt: now,
            lastCapturedAt: now,
            lastRxBytes: remote.rxBytes,
            lastTxBytes: remote.txBytes,
            lastRxDelta: rxDelta,
            lastTxDelta: txDelta,
            lastHandshakeUnix: remote.handshakeUnix,
            lastOnline: online,
            sparkline: nextSparkline,
          },
        });

        sampleRows.push({
          peerId: peer.id,
          capturedAt: now,
          rxBytes: remote.rxBytes,
          txBytes: remote.txBytes,
          rxDelta,
          txDelta,
          handshakeUnix: remote.handshakeUnix,
          online,
        });
        if (kind) {
          presenceRows.push({
            peerId: peer.id,
            kind,
            occurredAt: now,
            endpoint: remote.endpoint,
            ...eventGeo,
          });
        }
        hourlyWrites.push({ peerId: peer.id, rxDelta, txDelta, online });

        if (!kind && remote.endpoint && lastEvent && !lastEvent.endpoint) {
          const backfillGeo = snapshotGeo(peer, remote.endpoint);
          presenceBackfills.push({
            id: lastEvent.id,
            endpoint: remote.endpoint,
            ...backfillGeo,
          });
          lastEvent.endpoint = remote.endpoint;
        }
      }

      if (sampleRows.length > 0) {
        await tx.peerSample.createMany({ data: sampleRows });
      }
      if (presenceRows.length > 0) {
        await tx.peerPresenceEvent.createMany({ data: presenceRows });
      }
      for (const backfill of presenceBackfills) {
        await tx.peerPresenceEvent.update({
          where: { id: backfill.id },
          data: {
            endpoint: backfill.endpoint,
            countryName: backfill.countryName,
            cityName: backfill.cityName,
            organization: backfill.organization,
          },
        });
      }
      for (const item of hourlyWrites) {
        await tx.peerHourlySample.upsert({
          where: { peerId_hourStart: { peerId: item.peerId, hourStart } },
          update: {
            rxDelta: { increment: item.rxDelta },
            txDelta: { increment: item.txDelta },
            onlineSecs: { increment: item.online ? POLL_INTERVAL_SEC : 0 },
            samples: { increment: 1 },
          },
          create: {
            peerId: item.peerId,
            serverId,
            hourStart,
            rxDelta: item.rxDelta,
            txDelta: item.txDelta,
            onlineSecs: item.online ? POLL_INTERVAL_SEC : 0,
            samples: 1,
          },
        });
      }

      const removal = planPeerRemovals(existing, seen, peerListComplete);
      if (removal.deleteIds.length > 0) {
        await tx.peer.deleteMany({ where: { id: { in: removal.deleteIds } } });
      }
      if (removal.markRemovedIds.length > 0) {
        await tx.peer.updateMany({
          where: { id: { in: removal.markRemovedIds } },
          data: { status: "REMOVED", removedAt: now, lastOnline: false },
        });
      }

      await tx.serverSample.create({
        data: {
          serverId,
          capturedAt: now,
          running,
          peerCount: parsed.peers.length,
          onlineCount,
          rxDelta: rxDeltaSum,
          txDelta: txDeltaSum,
        },
      });

      if (serverUpdate) {
        await tx.server.update({
          where: { id: serverId },
          data: serverUpdate,
        });
      }

      return removal;
    },
    { timeout: 30_000 },
  );

  if (!peerListComplete) {
    console.warn(`[collector] skip peer removal server=${serverId}: poll output has no closing marker`);
  }
  if (removalSummary.deleteIds.length > 0) {
    console.info(`[collector] deleted peers server=${serverId} count=${removalSummary.deleteIds.length}`);
  }
  if (removalSummary.markRemovedIds.length > 0) {
    console.info(`[collector] marked removed peers server=${serverId} count=${removalSummary.markRemovedIds.length}`);
  }
}

export async function pruneOldSamples() {
  const settings = await ensureAppSettings();
  const now = new Date();
  const sampleCutoff = rawSampleCutoff(now.getTime());
  const journalCutoff = presenceCutoff(now.getTime());
  const auditCut = auditCutoff(now.getTime());
  const hourlyCutoff = new Date(now.getTime() - settings.hourlyRetentionDays * 24 * 60 * 60 * 1000);
  const [peers, servers] = await Promise.all([
    db.peer.findMany({ select: { id: true } }),
    db.server.findMany({ select: { id: true } }),
  ]);
  for (const peer of peers) {
    await db.peerSample.deleteMany({ where: { peerId: peer.id, capturedAt: { lt: sampleCutoff } } });
  }
  for (const server of servers) {
    await db.serverSample.deleteMany({ where: { serverId: server.id, capturedAt: { lt: sampleCutoff } } });
  }
  await db.peerPresenceEvent.deleteMany({ where: { occurredAt: { lt: journalCutoff } } });
  await db.peerHourlySample.deleteMany({ where: { hourStart: { lt: hourlyCutoff } } });
  await db.ipGeoCache.deleteMany({ where: { lookedUpAt: { lt: journalCutoff } } });
  await db.auditEvent.deleteMany({ where: { createdAt: { lt: auditCut } } });
  await db.session.deleteMany({ where: { expiresAt: { lt: now } } });
  await db.verification.deleteMany({ where: { expiresAt: { lt: now } } });
}

