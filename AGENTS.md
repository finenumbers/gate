# AGENTS.md — Gate

## 1. Project Overview & Non-Negotiable Security Invariants

**Gate** is a strictly **read-only** monitoring and traffic statistics web service for existing **AmneziaVPN / AmneziaWG 3.1** servers.

- **Stack:** Next.js 15 (`output: "standalone"`), React 19, TypeScript (strict), Tailwind CSS v4, PostgreSQL 16, Prisma 6, Better Auth, `ssh2`, `dockerode`, Node 22 (in Docker/CI).
- **Read-Only VPN Invariant (CRITICAL):** Gate never installs protocols, modifies VPN configs, writes to `clientsTable` / `awg0.conf`, reads private/secret keys, or changes container lifecycle.
  - Every remote SSH or local Docker VPN command MUST be constructed through `src/lib/amnezia/commands.ts` and guarded by `assertReadOnlyCommand` + `AWG_CONTAINER_NAME` (`/^amnezia-awg[0-9a-z-]*$/`; local `docker-agent` is strictly `amnezia-awg2`).
  - Allowed operations are strictly template-based `docker ps/inspect`, `docker exec ... awg show all <non-secret-selector>`, and `cat /opt/amnezia/awg/clientsTable`.
  - Forbidden tokens (`dump`, `private-key`, `preshared-keys`, `header-protection-key`, `awg0.conf`, `wg0.conf`, `awg set`, `awg syncconf`, `docker restart/stop/rm/run/start/cp`, `iptables`, `sysctl`, etc.) must remain blocked and covered by `src/lib/amnezia/commands.test.ts`.
  - *Exception boundary:* `awg show awg0 dump` is used **only** inside Gate's own `awg` client container (`src/awg-agent/tunnel.ts`) to inspect its local client tunnel interface, never on monitored VPN servers.
- **Auth & Single-Admin Defense-in-Depth:**
  - Single-admin is enforced across **3 layers**: Better Auth `/sign-up/email` before-hook, `databaseHooks.user.create.before` (`src/lib/auth.ts`), and the PostgreSQL unique expression index `user_single_admin` (`prisma/schema.prisma`). Do not weaken any layer.
  - `src/middleware.ts` checks **cookie presence only** (fast redirect / `401`). Every Server Action, protected Server Component, and protected API route MUST enforce `requireSession()` (`src/lib/session.ts`).
  - Public routes are strictly `/login`, `/setup`, `/api/auth/*`, and `/api/health`; `callbackUrl` must pass `safeCallbackUrl()`.
- **Secrets, Cryptography & SSH Trust:**
  - SSH credentials (`ServerCredential`) and the AmneziaWG client config (`AwgClientConfig`) are encrypted at rest with `APP_ENCRYPTION_KEY` (32-byte base64, `src/lib/crypto.ts`). Production runtime (`src/lib/env.ts`) MUST fail fast if `APP_ENCRYPTION_KEY` or `BETTER_AUTH_SECRET` is missing. Never log decrypted credentials, private keys, tokens, or `.conf` payloads.
  - **SSH Host Key Pinning (TOFU):** First successful SSH connection pins `sshHostKeyFingerprint`; subsequent polls enforce exact match via `createHostKeyVerifier` (`src/lib/ssh/host-key.ts`).
  - **Passwordless Docker only:** Remote Docker uses `docker` or `sudo -n docker` — never pass passwords to `sudo`.
- **Sidecar Isolation (`docker-agent`, `awg`):**
  - Both agents require non-empty Bearer tokens (`GATE_DOCKER_AGENT_TOKEN`, `GATE_AWG_TOKEN`), exit immediately if unset, never publish host ports, and never join the NPM `proxy` network.
  - `docker-agent` rejects request bodies (`content-length > 0`) and only inspects/execs `amnezia-awg2` using `pollInnerScript()` with timeout and 1 MB stdout cap.
  - `awg` never runs `awg-quick`: `renderSetconf` (`src/lib/awg/conf.ts`) strips `PreUp`/`PostUp`/`PreDown`/`PostDown`/`DNS`/`Table`/`SaveConfig`, writes the temporary config only to `tmpfs` `/run/gate-awg/awg0.conf` (`0600`), and unlinks it in `finally`.
  - `awg` enforces `assertDirectPath()` (forbids `0.0.0.0/0` / `::/0` default route via `awg0`, `/etc/resolv.conf` changes, or `iptables`/`ip6tables` rules on `awg0`), restricts HTTP `CONNECT` strictly to active routes (`tunnel.hasRoute(ip)`), refuses to route its own tunnel endpoint into `awg0`, and requires `net.ipv4.conf.{all,default}.rp_filter=2`. Stopping `awg` must never break direct SSH or `LOCAL_DOCKER` polling.
- **Language Conventions:**
  - User-facing UI copy, validation errors, release notes, and `README.md` are in **Russian**.
  - Code, identifiers, Prisma schema, tests, and git commit messages are in **English** (short single-sentence summary ending with a period, e.g., `Refresh TSPU badges with a Cheburcheck API token.`).

---

## 2. Runtime, Polling & Data Integrity Invariants

- **Single-Writer Poller Lease & Fencing (`src/server/poller.ts`, `src/server/poller-runtime.ts`):**
  - Only one worker owns `poller_lease` (`id = "default"`, 45s TTL, 15s heartbeat, monotonic `epoch`).
  - Every background DB write (collector, GeoIP enrichment, Cheburcheck block-check) MUST check `canCommitPoll()` before writing so a stale worker cannot commit after lease loss or shutdown.
  - On lease loss or epoch change, all pooled SSH sessions are closed immediately (`getSshSessionRegistry().closeAll()`).
  - On `SIGTERM`/`SIGINT`, `poller` drains in-flight work (15s failsafe, `stop_grace_period: 20s`) and explicitly releases `poller_lease`. `docker/poller-health.cjs` checks DB + live lease + poll freshness (`<= 180s`) and must always run `db.$disconnect()` in `finally`.
  - Per-server polls are serialized via `queueFor(serverId)` with no overlapping runs (`POLL_INTERVAL_SEC = 15`, `POLL_DEADLINE_MS = 120_000`).
- **Metrics & Zero-Fabrication (`src/lib/amnezia/parse.ts`, `peer-sync.ts`, `presence.ts`):**
  - Missing or unparseable `transfer` / `latest-handshakes` fails the poll — never fabricate zeros.
  - `computeDelta`: first sample (`previous === null`) yields `0n`; counter reset (`current < previous`) yields `current`.
  - Peer removal runs only when output contains a closing marker (`isPeerListComplete`) and uses a 2-step cycle (first missing poll marks `REMOVED`, second deletes the row). `PeerHourlySample.peerId` uses `onDelete: SetNull` so 30d server totals survive peer deletion.
  - Presence thresholds (`src/server/poll-defaults.ts`): online `<= 180s` since handshake (clamped `>= 0` for clock skew), sample fresh `<= 120s`, protocol-only traffic `<= 4096 B` per 15s tick (UI distinction `онлайн · сессия` vs `онлайн`).
  - Traffic windows: `30m` and `24h` read raw samples; `30d` reads `peer_hourly_sample` aligned to UTC hour start (`alignedHourlySince`). Peers sharing `vpnName` on a server are aggregated in the peers matrix.
- **Data Retention & Bounded DB Growth (`src/server/poll-defaults.ts`, `docker/migrate-entrypoint.sh`):**
  - Raw 15s samples (`peer_sample`, `server_sample`): **48h**, pruned hourly per `peerId`/`serverId` (to use composite indexes) and on deploy in `migrate` followed by `VACUUM (ANALYZE)`.
  - `peer_presence_event` & `ip_geo_cache`: **30d**; `audit_event`: **90d**; `peer_hourly_sample`: `AppSettings.hourlyRetentionDays` (default **365d**); expired `session` & `verification` rows pruned hourly.
  - Hot read fields `Peer.last*` and 192-point `Peer.sparkline` are updated on each poll and backfilled by `migrate` when null.
- **GET Purity, Mutation Hygiene & UI Refresh:**
  - `GET` / SSR page renders must be strictly side-effect-free (e.g., `/awg` only reads status/routes; `syncAwgRoutes()` runs only on mutations and poller ticks).
  - Changing `server.host` MUST clear host-derived fields (`resolvedIps`, `lastIcmp*`, `lastBlock*`); changing `host` or `port` resets/re-verifies `sshHostKey*` and invalidates pooled SSH sessions.
  - Failed onboarding deletes the newly created `Server`; failed `saveAwgClientConf` rolls back the previous config and calls `syncAwgRoutes()`.
  - `deleteServer` releases runtime queues/SSH first and runs `assertServerDataGone` inside the transaction across all 9 dependent tables.
  - At most one `LOCAL_DOCKER` server is allowed (PostgreSQL partial unique index `server_one_local_docker`).
  - `LiveRefresh` (`src/components/layout/live-refresh.tsx`, 15s) pauses when the tab is hidden, on `/servers/new` and `/awg`, when `<dialog open>` is visible, or while editing a form control.
- **Non-Destructive External Probes & Stream Safety:**
  - ICMP, GeoIP, and Cheburcheck failures must NEVER fail VPN stats polling or overwrite the last saved value (empty RTT is written only when all 3 ICMP echoes genuinely time out).
  - Private, loopback, link-local, and CGNAT hosts/IPs (unified IPv4/IPv6 classification in `src/lib/net/ip-classify.ts`) are never sent to Cheburcheck or GeoIP.
  - In `negotiateAwgConnect` (`src/lib/awg/agent-client.ts`), `socket.pause()` MUST precede `socket.unshift(split.rest)` so coalesced SSH banner bytes after `HTTP/1.1 200` are preserved. `SshClient.connect` (`src/lib/ssh/client.ts`) must reject immediately on early `"close"` before `"ready"`.

---

## 3. Architecture & Container Topology

A single multi-stage `Dockerfile` (`node:22-bookworm-slim`) builds 5 runtime images declared in `docker-bake.hcl`:

| Service / Container | Dockerfile Target | Port | Role & Security Boundaries |
| --- | --- | --- | --- |
| `app` (`finenumbers-gate-app`) | `runner` | `8088` | Next.js standalone UI, Server Actions, Better Auth, `/api/health`. Joins external network `proxy` (NPM). In production (`NODE_ENV=production`), in-process poller is OFF unless `GATE_RUN_POLLER=1`. |
| `poller` (`finenumbers-gate-poller`) | `poller` | — | Background worker (`dist/poller.cjs`, `cap_add: NET_RAW`). Acquires `poller_lease`, polls VPN stats (SSH or `docker-agent`), runs 3-echo ICMP ping (keeps min RTT), GeoIP lookups, and Cheburcheck TSPU probes. Joins `proxy` (for local GeoIP if present). |
| `migrate` (`finenumbers-gate-migrate`) | `migrator` | — | One-shot `docker/migrate-entrypoint.sh`: runs `prisma migrate deploy`, prunes `peer_sample`/`server_sample` > 48h, runs `VACUUM`, and backfills `Peer.last*` / `sparkline`. |
| `docker-agent` (`finenumbers-gate-docker-agent`) | `docker-agent` | `8090` | Internal HTTP agent (`dist/docker-agent.cjs`) mounting `/var/run/docker.sock`. Bearer-protected (`GATE_DOCKER_AGENT_TOKEN`), strictly scoped to read-only inspection/exec on `amnezia-awg2` via `pollInnerScript()`. Never exposed to `proxy` or host ports. |
| `awg` (`finenumbers-gate-awg`) | `awg` | `8091` | Optional `amneziawg-go` client tunnel + HTTP CONNECT proxy + ICMP (`dist/awg-agent.cjs`, `NET_ADMIN`/`NET_RAW`, `/dev/net/tun`), Bearer-protected (`GATE_AWG_TOKEN`). Routes **only** hosts explicitly flagged `accessViaAwg = true`; must never install a `0.0.0.0/0` default route or override container DNS. Never exposed to `proxy` or host ports. |

---

## 4. Codebase Map

- `src/app/(app)/`, `src/app/(auth)/`, `src/app/api/` — Next.js App Router pages (overview, servers, peers matrix, AWG client, login, setup) and API routes (`/api/auth`, `/api/health`).
- `src/components/` — UI components (`ui/`, `servers/`, `peers/`, `charts/`, `awg/`, `auth/`, `layout/`, `settings/`).
- `src/server/actions/` — Next.js Server Actions (`servers.ts`, `awg.ts`).
- `src/server/services/` — Core server logic (`collector`, `server`, `awg-client`, `block-check`, `geoip`, `identity`, `audit`, `setup`, `database`).
- `src/server/poller*.ts`, `src/worker/main.ts` — Poller orchestration, concurrency queues, lease lifecycle, and `src/worker/server-only-stub.ts` used during esbuild bundling.
- `src/lib/` — Pure domain modules and unit tests (`amnezia/`, `awg/`, `block-check/`, `docker/`, `net/`, `ssh/`, `validations/`, `crypto.ts`, `auth.ts`, `db.ts`, `env.ts`).
- `src/docker-agent/`, `src/awg-agent/` — Standalone Node HTTP agents bundled via `esbuild`.
- `prisma/` — `schema.prisma` and ordered SQL migrations.
- `deploy/portainer.stack.yml` — Production Portainer Compose stack.
- `docker/` — Container entrypoints and poller healthcheck (`docker/poller-health.cjs`).

---

## 5. Verification & Build Commands

Run relevant checks before finishing changes:

- **Unit tests:** `npm test`
  - Uses Node's built-in test runner via `tsx` on: `src/lib/*.test.ts`, `src/lib/**/*.test.ts`, `src/server/*.test.ts`, `src/server/**/*.test.ts`, `src/awg-agent/*.test.ts`. Place new tests under these globs (or update `package.json`).
- **Typecheck:** `npx tsc --noEmit`
- **Lint:** `npm run lint`
- **Production Next.js build (includes typecheck):** `npm run build`
  - *macOS sandbox gotcha:* `browserslist` traverses up to `/Users/<user>/package.json` and may fail with `EPERM` inside a restricted sandbox. Run inside Docker (Node 22) or outside the sandbox when needed.
- **Prisma schema validation & client generation:**
  - `DATABASE_URL=postgresql://gate:gate@localhost:5435/gate?schema=public npx prisma validate`
  - `npm run db:generate`
- **Standalone worker/agent bundle checks** (match `Dockerfile` flags; write to `/tmp/` locally to keep the workspace clean):
  ```bash
  npx esbuild src/worker/main.ts --bundle --platform=node --outfile=/tmp/poller.cjs --alias:server-only=./src/worker/server-only-stub.ts --external:@prisma/client --external:ssh2
  npx esbuild src/docker-agent/main.ts --bundle --platform=node --outfile=/tmp/docker-agent.cjs --external:dockerode
  npx esbuild src/awg-agent/main.ts --bundle --platform=node --outfile=/tmp/awg-agent.cjs
  ```
- **Docker Compose & Bake validation:**
  - `docker buildx bake -f docker-bake.hcl --print` (always pass `-f docker-bake.hcl`; omitting `-f` makes bake load `docker-compose.yml` too).
  - `docker compose -f deploy/portainer.stack.yml config --quiet` (requires prod env vars to be set in the shell when validating).

### Known Environment & Baseline Gotchas
- **Node version parity:** CI and `Dockerfile` use **Node 22**. Prefer Docker / Node 22 when checking runtime or native dependency compatibility.
- **Local `.env`:** Never commit `.env` or secrets. Required vars for `docker compose up`: `BETTER_AUTH_SECRET`, `APP_ENCRYPTION_KEY`, `GATE_DOCKER_AGENT_TOKEN`, `GATE_AWG_TOKEN` (see `.env.example` and `scripts/generate-dev-env.sh`).

---

## 6. CI/CD & Production Deployment (`netsense.cloud`)

- **CI Pipeline (`.github/workflows/docker.yml`):**
  - On every PR and push to `main`: `npm ci` → `npx prisma generate` → `npx tsc --noEmit` → `npm run lint` → `npm test` (Node 22). Does **not** overwrite prod `:latest` images.
  - On stable GitHub Release (`release: [published]`, non-draft, non-prerelease, verified against `origin/main` HEAD) or manual `workflow_dispatch` on `main` (after `test` passes): builds and pushes all 5 `linux/amd64` images via `docker-bake.hcl` (`:latest` + `:vX.Y.Z`) to `ghcr.io/finenumbers/gate*:latest`, then sends `POST` to `secrets.PORTAINER_WEBHOOK_URL` (if configured):
    - `ghcr.io/finenumbers/gate:latest`
    - `ghcr.io/finenumbers/gate-poller:latest`
    - `ghcr.io/finenumbers/gate-migrate:latest`
    - `ghcr.io/finenumbers/gate-docker-agent:latest`
    - `ghcr.io/finenumbers/gate-awg:latest`
- **Production Environment:**
  - Hosted on **`netsense.cloud`** (SSH alias `FN-netsense.cloud`, Docker via `sudo -n docker`) running **Docker standalone** managed via **Portainer** (not Swarm).
  - Portainer stack `finenumbers-gate` tracks `https://github.com/finenumbers/gate`, branch `main`, compose file `deploy/portainer.stack.yml` with GitOps Webhook (`PORTAINER_WEBHOOK_URL`) and Re-pull image enabled.
  - Sits behind an existing Nginx Proxy Manager on external Docker network `proxy` (NPM forwards to `http://finenumbers-gate-app:8088`, WebSockets ON, Force SSL; `APP_URL` must match the public HTTPS origin with no trailing `/`).
  - Rollout flow: bump version in `package.json` and `package-lock.json` on `main` → push to `main` → create stable GitHub Release `vX.Y.Z` on `origin/main` HEAD → `Gate CI/CD` tests, publishes `:vX.Y.Z` + `:latest` to GHCR, and triggers `PORTAINER_WEBHOOK_URL` automatically.
- **Production SSH Safety:**
  - Treat `netsense.cloud` as strictly **read-only** by default (inspect `docker ps`, `docker logs -t`, `docker inspect`, network/health status). Always pass `-t` to `docker logs` so buffered `stdout`/`stderr` lines stay in chronological order.
  - **Never** restart/stop/recreate containers, run SQL writes, edit Portainer stack env/secrets, or touch `amnezia-awg*` containers on `netsense.cloud` without explicit user approval.

---

## 7. Change Checklists

- **New env variable:** keep `.env.example`, `docker-compose.yml`, `deploy/portainer.stack.yml`, `src/lib/env.ts` (if validated), and `README.md` in sync.
- **Database schema change:** add a forward-only Prisma migration under `prisma/migrations/`, check whether `docker/migrate-entrypoint.sh` touches the affected tables/columns, and run `npx prisma validate` + `npm run db:generate`.
- **Agent/worker dependency change:** ensure any new external dependency in `src/worker/`, `src/docker-agent/`, or `src/awg-agent/` matches the `esbuild --external:` flags and `npm ci --omit=dev` stages in `Dockerfile`.
- **Security / VPN polling change:** add or update tests in `src/lib/amnezia/commands.test.ts` (or relevant `src/lib/**` / `src/awg-agent/**` test files) and run `npm test`.
