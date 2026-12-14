import { compareServerName } from "@/lib/utils";

export type PeersMatrixServer = { id: string; name: string };

export type PeersMatrixPeer = { id: string; name: string; serverId: string };

export type PeersMatrixTraffic = Map<string, { rx: bigint; tx: bigint }>;

export type PeersMatrixCell = { peerId: string; rx: bigint; tx: bigint };

export type PeersMatrixRow = { name: string; cells: Array<PeersMatrixCell | null> };

export type PeersMatrix = {
  servers: PeersMatrixServer[];
  rows: PeersMatrixRow[];
};

export type PeersMatrixCellView = { peerId: string; rx: number; tx: number };

export type PeersMatrixView = {
  servers: PeersMatrixServer[];
  rows: Array<{ name: string; cells: Array<PeersMatrixCellView | null> }>;
};

export function serializeDirection(totals: { rx: bigint; tx: bigint }): { rx: number; tx: number } {
  return { rx: Number(totals.rx), tx: Number(totals.tx) };
}

export function serializePeersMatrix(matrix: PeersMatrix): PeersMatrixView {
  return {
    servers: matrix.servers,
    rows: matrix.rows.map((row) => ({
      name: row.name,
      cells: row.cells.map((cell) => (cell ? { peerId: cell.peerId, ...serializeDirection(cell) } : null)),
    })),
  };
}

export function trafficMapForWindow<K extends string>(
  totals: Map<string, Record<K, { rx: bigint; tx: bigint }>>,
  windowId: K,
): PeersMatrixTraffic {
  const traffic: PeersMatrixTraffic = new Map();
  for (const [peerId, windows] of totals) {
    traffic.set(peerId, windows[windowId]);
  }
  return traffic;
}

type CellDraft = { id: string; bestTotal: bigint; rx: bigint; tx: bigint };

export function buildPeersTrafficMatrix(
  servers: PeersMatrixServer[],
  peers: PeersMatrixPeer[],
  traffic: PeersMatrixTraffic,
): PeersMatrix {
  const serverIds = new Set(servers.map((server) => server.id));
  const byName = new Map<string, Map<string, CellDraft>>();

  for (const peer of peers) {
    const name = peer.name.trim();
    if (!name || !serverIds.has(peer.serverId)) {
      continue;
    }

    const byServer = byName.get(name) ?? new Map<string, CellDraft>();
    const previous = byServer.get(peer.serverId);
    const totals = traffic.get(peer.id) ?? { rx: 0n, tx: 0n };
    const peerTotal = totals.rx + totals.tx;

    if (!previous) {
      byServer.set(peer.serverId, {
        id: peer.id,
        bestTotal: peerTotal,
        rx: totals.rx,
        tx: totals.tx,
      });
    } else {
      const replaceLink =
        peerTotal > previous.bestTotal || (peerTotal === previous.bestTotal && peer.id < previous.id);
      byServer.set(peer.serverId, {
        id: replaceLink ? peer.id : previous.id,
        bestTotal: replaceLink ? peerTotal : previous.bestTotal,
        rx: previous.rx + totals.rx,
        tx: previous.tx + totals.tx,
      });
    }
    byName.set(name, byServer);
  }

  const rows = [...byName.entries()]
    .sort((left, right) => compareServerName(left[0], right[0]))
    .map(([name, byServer]) => ({
      name,
      cells: servers.map((server) => {
        const cell = byServer.get(server.id);
        return cell ? { peerId: cell.id, rx: cell.rx, tx: cell.tx } : null;
      }),
    }));

  return { servers, rows };
}
