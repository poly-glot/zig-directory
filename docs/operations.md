# Operating dmozdb

The runbook for the live site, https://directory.junaid.guru. Read it top to bottom once; after that the tables
and playbooks are for looking things up. Commands run from the repository root unless they say otherwise. Every
`kubectl` command needs `KUBECONFIG=~/.kube/oci` (the default context on the owner's machine is minikube) and the
namespace `dmozdb`:

```bash
export KUBECONFIG=~/.kube/oci
```

Numbers marked "measured" were taken on production in the week ending 2026-11-29. Anything marked "untested" has
never been done on this system. Backend environment variables are in the
[configuration table](../README.md#configuration); the wire ops are in the [protocol reference](protocol.md).

## 1. What runs where

One Oracle OKE cluster: two arm64 nodes, 1830m CPU and about 8.6 GiB allocatable each, shared with unrelated
workloads. Traefik is the ingress. `/mcp` and `/.well-known/oauth-protected-resource` go to the MCP service,
everything else to web. The manifests are `deployment/base/` with the overlay `deployment/overlays/main`.

| Workload | Replicas | What it stores | When it restarts |
|----------|----------|----------------|------------------|
| `statefulset/dmozdb` (Zig backend, binary protocol on 8080) | 1 | The directory: 3.04M links, 632k categories, on PVC `data-dmozdb-0` | Partial outage of about a minute; see [Backend restart](#what-a-backend-restart-looks-like) |
| `deployment/web` (Deno/Fresh, port 8000) | 2 to 4 (HPA at 70% CPU) | Nothing durable; a per-pod page cache in memory | Invisible: one pod is added before one is removed, and a stopping pod drains for up to 25 s. The new pod starts with an empty cache |
| `deployment/mcp` (FastMCP, port 8765) | 1, on purpose | MCP sessions in memory | Open MCP sessions are lost; clients initialise again |
| `statefulset/denokv` (port 4512) | 1 | Accounts, sessions, OAuth clients, rate-limit counters, on PVC `kv-data-denokv-0` | Sign-in and signed-in pages fail until it is back; see [denokv down](#denokv-down) |

Resources: dmozdb has 5 GiB memory (request equals limit) and 250m to 1500m CPU. It uses about 3.1 GiB of
anonymous memory (measured; 4.5 GiB before this week's fixes), which leaves about 1.9 GiB for the page cache.
Web pods have 512 to 768 MiB and 200m to 500m CPU each.

Both volumes are 50 GiB OCI block volumes (the smallest OCI offers; the claims ask for 10Gi and 1Gi). The dmozdb
volume runs at 10 VPU/GB, about 24 MB/s, and that disk is the slowest part of the system.

Files in `/var/lib/dmozdb`:

| File | Purpose |
|------|---------|
| `store.dat` (18 GB) | The data: 16 KB pages, header and B+Tree nodes |
| `wal.bin` | Write-ahead log; truncated at every checkpoint |
| `checkpoint.journal` | Page images of the checkpoint in progress; empty between checkpoints, redone on open after a crash |
| `snapshot.meta` | 64-byte superblock written by op 22 and `dmoz_import` |
| `derived.snap` (1.17 GB) | Facts index, URL bloom and vector indexes as of one checkpoint. Restored at boot instead of rebuilt. Missing or unreadable means every index is rebuilt by scanning `store.dat` |
| `store92k/` | An old 92k-link store kept as a rollback copy. Not read by the server |

Two Secrets are created by hand, not by kustomize or the pipeline: `denokv-auth` and `mcp-jwt-signing-key`. If one
is missing the apply still succeeds and the pod sits in `CreateContainerConfigError`. See
[First install](#first-install).

## 2. Day to day

### Health in one minute

```bash
kubectl -n dmozdb get pods -o wide
kubectl -n dmozdb get hpa web
kubectl -n dmozdb top pods
kubectl -n dmozdb get events --sort-by=.lastTimestamp | tail -20
deno run --allow-net --allow-env --no-config web/scripts/search-probe.ts
```

Healthy: `dmozdb-0`, `denokv-0`, one `mcp` and two to four `web` pods, all `Running` and ready with no recent
restarts. The probe sends a fixed set of cheap requests to production (14 routes, two rounds, then
`/healthz/backend`), prints one JSON line per path with `p50`, `p95` and `budget`, and exits 1 if any response is
not 2xx, any request takes over 10 s or a p95 is over its budget. Set `BASE=http://localhost:8000` to aim it
elsewhere.

`.github/workflows/search-monitor.yaml` is scheduled to run the same probe every ten minutes, but GitHub does not
keep to that schedule for this repository: on 2026-11-27 to 29 the scheduled runs were eight to nine hours apart.
Treat it as a check a few times a day, not as an uptime alarm. Run it by hand from the Actions tab at any time;
`drill=true` fails on purpose to exercise the report. A failing run opens
the GitHub issue "Search monitor failing", or comments on it if it is open. The first passing run comments and
closes it. The passing path has run; the failing path has never fired on a real outage.

### Health endpoints

Both are served by web.

| Path | Answers for | Used by |
|------|-------------|---------|
| `/healthz` | The web process only. It never calls dmozdb | The web startup and readiness probes |
| `/healthz/backend` | One root-category read from dmozdb within 2 s; `503` when that fails. The answer is shared for 2 s | The deploy smoke test and the search monitor |

The probes use `/healthz` so that a dmozdb restart does not take web pods out of the ingress. `/healthz/backend`
answering `200` means dmozdb answers reads; its search indexes may still be loading.

### Reading the logs

There is no log aggregation. `kubectl logs` is all there is, and a pod's log is gone when the pod is replaced.
Web pods write one JSON line per request (`/healthz` and static files are not logged):

```json
{"access":true,"method":"GET","path":"/category/arts","status":200,"ms":41,"dbMs":12,"dbCalls":3,"dbWaitMs":0.1,"ua":"...","ip":"10.244.0.1","xff":"10.244.0.1"}
```

`ms` is the whole request, `dbMs` the sum of its backend calls, `dbWaitMs` the time those calls queued inside the
web process. `ip` is always `10.244.0.1` today (see [Known gaps](#8-known-gaps)).

```bash
kubectl -n dmozdb logs -l app=web --tail=5000 --max-log-requests=4 | grep '"access":true' > access.log

# Slow requests
jq -c 'select(.ms > 1000) | {path, status, ms, dbMs, dbCalls, dbWaitMs}' access.log
# Error statuses by path
jq -r 'select(.status >= 500) | "\(.status) \(.path)"' access.log | sort | uniq -c | sort -rn | head
# Who is asking
jq -r .ua access.log | sort | uniq -c | sort -rn | head
```

Other lines worth a `grep`:

| Line | Meaning |
|------|---------|
| `{"search":...,"stages":{...}}` | One uncached search with its stage times |
| `{"dmozLaneReset":N,"reason":"...","rejected":n}` | A backend connection was dropped: a timeout or an error. A steady stream means the backend is slow or restarting |
| `{"shutdown":"draining"}` then `"drained"` | A normal web pod stop. `"deadline"` means a request was still running after 25 s |
| `{"rateLimitFailedOpen":"..."}` | denokv could not be reached and the attempt was allowed |

Backend log: `kubectl -n dmozdb logs dmozdb-0 --tail=200` (add `--previous` after a crash).

### Backend latency per operation

`web/scripts/op-latency.ts` asks dmozdb for its per-op percentiles since boot (op 23) and prints a table, the most
total time first. The backend trusts loopback, so a port-forward works:

```bash
kubectl -n dmozdb port-forward svc/dmozdb 18080:8080 &
cd web && DMOZDB_HOST=127.0.0.1 DMOZDB_PORT=18080 deno run -A scripts/op-latency.ts
```

The `stats` op (15) has the counters behind the home page figures plus `cache_hits`, `cache_misses` and
`wal_pending`; a `wal_pending` that stays high means writes outpace flushes.

Never send ad-hoc queries through that port-forward. An ad-hoc fact query crashed production on 2026-11-19. Try a
new query shape locally first, and probe production only with `search-probe.ts`.

## 3. Deploys

A push to `main` runs `.github/workflows/cd.yaml`: tests (`ci.yaml`), image builds, then the deploy job. Deploys
run one at a time and a running one is never cancelled. The steps, and what red means at each:

| Step | What it does | If it fails |
|------|--------------|-------------|
| Skip when superseded | Skips the deploy if the web image already running was built from a newer commit | Red only when it cannot read the live image. Nothing was applied |
| Apply | Writes the new tags into the overlay in the job's working tree and runs `kubectl apply -k`. Web and mcp tags change on every push. The backend tag is the last commit that touched `src`, `build.zig`, `build.zig.zon`, `Dockerfile.backend`, `entrypoint.backend.sh` or `models/vector_model.bin`, so a web-only merge does not restart dmozdb | Nothing or part of the change was applied; read the log |
| Wait for web and mcp | Up to 5 minutes each | The failed Deployment is undone to the revision that was serving. The old pods never stopped serving. `main` is unchanged |
| Wait for dmozdb | Up to 40 minutes; returns at once when the backend tag did not change | The new backend image is still in place and is not undone. Go to [Backend restart loop or slow boot](#backend-restart-loop-or-slow-boot) |
| Smoke test | Waits for `/healthz/backend`, then runs the probe with every budget raised to 10 s. Three tries 30 s apart, or 20 tries 60 s apart when the backend image changed | The new images are running and `main` is unchanged. Run the probe yourself and decide |
| Record tags | Commits the image tags to `main` with `[skip ci]` | The cluster is ahead of `main`. Do not `kubectl apply -k` from a checkout until the tags are fixed; it would roll production back |

`main` therefore names the last deploy that passed every step, not the last one attempted.

### Rolling web or mcp back

```bash
kubectl -n dmozdb rollout undo deployment/web
kubectl -n dmozdb rollout undo deployment/mcp
kubectl -n dmozdb rollout status deployment/web
```

The next push to `main` applies its own tags again, so revert or fix the commit as well.

### Why the backend is never rolled back automatically

A new `dmozdb` may upgrade the store format when it opens `store.dat`. The upgrade is one-way: an older binary
cannot open the upgraded store. Before going back to an older backend image, check whether the release you are
leaving changed the store format. If it did, the old binary needs a store from before the upgrade (a volume
backup), not just the old image.

### What a backend restart looks like

On SIGTERM the backend stops accepting, runs a final checkpoint and writes a fresh `derived.snap`. That write takes
most of a minute, which is why `terminationGracePeriodSeconds` is 300. Do not force-delete the pod: a kill during
the write costs a 15 minute rebuild on the next boot.

Measured: the pod was Ready 63 s after it was replaced. While it is down, web answers popular pages from its
cache (`200`) and uncached pages with `503` and `Retry-After: 30`. These log lines prove a healthy boot:

```text
derived snapshot restored at seq N: facts=true url_bloom=true category_vectors=true link_vectors=true in ~46000 ms
recover: complete; ready to listen
facts views and adjacency built in ~2700 ms
```

Any `=false`, or `no derived snapshot: every index loads by scanning the store`, or `derived snapshot
unreadable`, means the indexes are being rebuilt from `store.dat`: about 15 minutes during which search returns
nothing and fact queries answer "still loading". Browsing works throughout. An idle hour then logs `derived
snapshot skipped at seq N: unchanged since it was written`, which is normal.

### First install

```bash
kubectl apply -k deployment/metrics-server   # the HPA needs it
kubectl create namespace dmozdb
kubectl create secret generic denokv-auth -n dmozdb --from-literal=token="$(openssl rand -hex 32)"
cd web && deno run -A scripts/generate-jwt-keypair.ts
```

The script prints the keypair in `.env` form. Write each value to a file and load it:

```bash
kubectl create secret generic mcp-jwt-signing-key -n dmozdb \
  --from-file=private-key-pem=./private-key-pem --from-file=public-key-jwk=./public-key-jwk
kubectl apply -k deployment/overlays/main
```

Rotating that keypair invalidates every MCP access token; clients get `401 invalid_token` and sign in again. The
image-pull Secret `ocirsecret` is copied into the namespace by the pipeline on every run.

## 4. Incident playbooks

### Site slow

- **Check:** the slow-request `jq` line above. Compare `ms` with `dbMs`.
- `dbMs` high on many different category paths: the backend's disk. Long-tail pages are bound by it (p95 around
  0.5 s, now and then 1 to 3 s). Look at the user agents; it is usually a crawler. Go to
  [A crawler or abusive client](#a-crawler-or-abusive-client).
- `dbMs` low but `ms` high, or `kubectl -n dmozdb top pods` shows web pods at their 500m limit: web CPU. Check
  `kubectl -n dmozdb get hpa web`. If it is already at 4 there is no more to add on this cluster.
- Everything slow at once: someone may have started "run verifier" or "rebuild index" in `/admin` (the backend logs
  `verifier run requested` or `rebuild run requested`, and `/admin/integrity` shows it running). The scan runs on a
  background thread and reads the whole store for about 15 minutes, which pushes the page cache out. Wait; do not
  restart the backend.

### Site returning 503

- **Check:** `curl -s -o /dev/null -w '%{http_code}\n' https://directory.junaid.guru/healthz/backend` and
  `kubectl -n dmozdb get pod dmozdb-0`.
- Backend pod restarting or not ready: this is the normal picture of a backend restart. Follow its log and wait
  for the three lines above. Cached pages keep answering `200`.
- Backend ready but `/healthz/backend` is `503`: read `kubectl -n dmozdb logs -l app=web --tail=200 | grep
  dmozLaneReset`. Timeouts mean the backend is overloaded (see Site slow). If only searches fail with "still
  loading", the indexes are rebuilding; see the next playbook.
- `503` from every path including `/healthz`: no web pod is ready. See [Web pods unready](#web-pods-unready).

### Backend restart loop or slow boot

- **Check:** `kubectl -n dmozdb describe pod dmozdb-0` (look at `Last State` and events) and
  `kubectl -n dmozdb logs dmozdb-0 --previous --tail=100`.
- `OOMKilled`: it passed 5 GiB. Note what was running, let it restart, and do not raise the limit without checking
  node headroom; the node runs near full.
- Pod running but not ready for minutes, log shows scanning instead of `derived snapshot restored`: the snapshot
  was missing, stale or torn (a crash or a kill during shutdown). Wait about 15 minutes. The startup probe allows
  an hour, so the kubelet will not kill it. The next clean checkpoint writes a new snapshot.
- First boot of a release that changed the store format: it recounts every category before listening, 10 to 30
  minutes (estimated). Leave it; a pod killed mid-recount starts again from the beginning.
- A panic in the log on every boot: stop. Do not delete files in the data directory. Take a volume backup, then
  decide between a fixed image and a restore.

### Web pods unready

- **Check:** `kubectl -n dmozdb get pods -l app=web`, then `describe` and `logs` on one of them.
- `CreateContainerConfigError`: a Secret is missing. See [First install](#first-install).
- `ImagePullBackOff`: `ocirsecret` is missing or expired in the namespace; re-run the deploy job.
- Crash on start after a deploy: the pipeline should already have undone it. If not, `rollout undo` as above.
- `Pending`: the nodes are full. `kubectl describe pod` shows which resource. Web readiness does not depend on
  dmozdb, so a backend problem never causes this.

### Sign-in refused for everyone

Sign-in answers `429` with `Retry-After`. Failed sign-ins count against a site-wide ceiling of 600 in 10 minutes
and a per-account ceiling of 10 in 10 minutes. A correct password gives its attempt back.

- One account refused: someone, possibly a stranger, failed that account's password ten times. Wait for the
  window.
- Everyone refused: a guessing run spent the site ceiling. Find it with
  `grep -E '"path":"/(auth/login|api/auth)' access.log | jq -r .ua | sort | uniq -c | sort -rn`.
- There is no tool to see or clear the counters. They are keys under `["rate_limit", ...]` in denokv and windows
  are fixed, so the longest wait is 10 minutes for sign-in (1 hour for sign-up, 1 minute for OAuth token and
  authorise). If the run continues, the ceiling fills again; block the client as in the next playbook.
- Sign-in fails with an error instead of `429`: check denokv.

### A crawler or abusive client

ClaudeBot, GPTBot and Amazonbot crawl all the time. Every request arrives with `X-Forwarded-For: 10.244.0.1`, so
nothing in the system can tell one visitor from another: there is no per-address limit and no way to block an
address.

- **Check:** the user-agent `jq` line above.
- A crawler that honours `robots.txt`: edit `web/static/robots.txt` and deploy. `Crawl-delay: 5` cut ClaudeBot from
  about 5 requests/s to about 0.1. It already disallows `/search`, `/api/` and the `sort` and `tag` variants.
- A client that ignores it: the only handle is its user agent. As a manual stopgap, add a Traefik route that
  matches the `User-Agent` header and refuses it. That lives in the infrastructure repository, not here, and
  has not been written or tested. A client that changes its user agent defeats it.
- Meanwhile the HPA scales web to 4 on its own. More web pods do not help when the backend disk is the limit.

### Disk filling

- **Check:** `kubectl -n dmozdb exec dmozdb-0 -- df -h /var/lib/dmozdb` and
  `kubectl -n dmozdb exec dmozdb-0 -- du -sh /var/lib/dmozdb/*`.
- Expected: `store.dat` 18 GB, `derived.snap` 1.17 GB (plus the same again as `derived.snap.tmp` while one is
  being written), a small `wal.bin`, all inside 50 GiB.
- A large `wal.bin` means checkpoints are failing; read the backend log before anything else.
- To free space, `store92k/` can go, at the price of the rollback copy. That is the owner's decision. Never delete
  `wal.bin`, `checkpoint.journal` or `store.dat`.
- A full disk fails writes, not reads. The volume can be grown in OCI; that is infrastructure work.

### denokv down

Read from the code, not tested on production.

- **Still works:** anonymous browsing, search, category and link pages, and the anonymous MCP read tools. A
  request without a session cookie never touches the store.
- **Fails:** sign-in, sign-up, OAuth, `/dashboard`, `/submit`, `/admin`, and any page requested with a session
  cookie (the session lookup throws). Rate limits fail open and log `rateLimitFailedOpen`.
- **Check:** `kubectl -n dmozdb get pod denokv-0` and its log.
- **Action:** `kubectl -n dmozdb delete pod denokv-0` restarts it on the same volume. If the SQLite file is
  damaged, restore the volume backup; accounts created since are lost.

## 5. Capacity

Measured with `k6/stress.js`, which requests the home page, 21 fixed category paths and 10 fixed searches:

| | Users | Requests/s | p95 | Failures |
|-|-------|-----------|-----|----------|
| Before this week's fixes | 20 | about 10 | 2.5 s | |
| Before | 50 | about 10 | 8.4 s | |
| After | 100 | 120 | 109 ms | none; the HPA went from 2 to 4 pods |

Those are popular, cacheable URLs. The long tail is different: every request is a different category page, the web
cache cannot help, and each page costs the backend its reads plus a scan for related categories. Measured on
2026-11-29 with 6,000 random category paths, two minutes per step, no failures and no restarts:

| Users | Requests/s | p95 | Backend CPU |
|-------|-----------|-----|-------------|
| 20 | 23 | 0.31 s | 0.75 of 1.5 cores |
| 50 | 46 | 0.92 s | 1.17 |
| 100 | 63 | 1.9 s | 1.37 |

So the worst case holds about 45 requests a second under a one second p95, and it is the backend's CPU limit that
ends it. A crawler walking the whole tree is long-tail load.

| Tier | What limits it |
|------|----------------|
| web | CPU for rendering. 4 pods is the ceiling the cluster can fit |
| dmozdb | 1500m CPU once the page cache is warm; disk throughput (about 24 MB/s) while it is cold; one replica |
| denokv | Not measured. Only signed-in traffic and the limiters touch it |
| Cluster | Shared nodes that run near full on memory |

### Running the load test

Against production it is the owner's call each time. The script needs `BASE_URL` and defaults to 10 users for one
minute. Start at 20:

```bash
k6 run -e BASE_URL=https://directory.junaid.guru -e VUS=20 -e DURATION=1m k6/stress.js
```

Watch `kubectl -n dmozdb get hpa web -w`, `kubectl -n dmozdb top pods` and the `dmozdb-0` restart count in a
second terminal. Stop (`Ctrl-C`) if failures appear or the backend restarts. Go to 50, then 100, only when the
step before was clean. `-e STAGED=1` ramps to `VUS`, holds, spikes to twice `VUS` and ramps down. The run fails
its own thresholds at 1% errors, p95 over 800 ms or p99 over 2 s.

Locally, against `deno task dev` or the devcontainer:

```bash
k6 run -e BASE_URL=http://localhost:8000 -e VUS=20 -e DURATION=1m k6/stress.js
```

## 6. Backup and restore

**What exists.** No schedule. Two manual OCI block-volume backups from 2026-11-29:
`dmozdb-data-manual-2026-11-29` (48 GB) and `denokv-data-manual-2026-11-29` (2 GB). They are crash-consistent
point-in-time copies of a running volume. The engine recovers such a copy by replaying its WAL, the same path that
the kill -9 tests exercise.

**A restore has never been rehearsed.** The procedure below is untested. The OCI steps are done in the console or
CLI and are not in this repository.

1. Create a block volume from the backup in the same availability domain as the nodes, `UK-LONDON-1-AD-1`. Note
   its OCID.
2. `kubectl -n dmozdb scale statefulset/dmozdb --replicas=0` and wait for the pod to go.
3. Keep the damaged volume: set `persistentVolumeReclaimPolicy: Retain` on the PersistentVolume that
   `data-dmozdb-0` is bound to, save its YAML (`kubectl get pv <name> -o yaml`), then delete the claim
   `data-dmozdb-0`.
4. Create a static PersistentVolume for the new volume. Copy the storage class, CSI driver, `fsType` and node
   affinity from the saved YAML; set `csi.volumeHandle` to the new OCID and a `claimRef` naming `data-dmozdb-0`
   in namespace `dmozdb`.
5. `kubectl -n dmozdb scale statefulset/dmozdb --replicas=1`. The StatefulSet recreates the claim and it binds to
   the reserved volume.
6. Follow the log. Expect WAL replay, then `recover: complete; ready to listen`. `derived.snap` in a
   crash-consistent copy may be stale or torn; if it is refused, the indexes rebuild in about 15 minutes.
7. Compare the link and category counts on the home page with the figures before the incident (3.04M and 632k on
   2026-11-29), then run the probe.

denokv is the same procedure with `kv-data-denokv-0` and `statefulset/denokv`.

Outside Kubernetes there is no online file-level backup. Stop the server (SIGTERM runs a final checkpoint) and copy
`store.dat` and `wal.bin`; `snapshot.meta` alone is not a backup. Store format upgrades are one-way, so a backup
taken before an upgrade is the only way back to the older binary.

**To rehearse:** restore both backups into a scratch namespace, boot dmozdb on the restored volume, time it and
compare counts; then put a schedule on both volumes (an OCI backup policy) and write down the retention.

## 7. Limits and their values

| Limit | Value | Where |
|-------|-------|-------|
| Request body | 64 KiB, then `413` | `web/lib/body-limit.ts` |
| Sign-in, sign-up, OAuth and submission ceilings | The limiter table | [`.claude/rules/web.md`, Abuse limits](../.claude/rules/web.md#abuse-limits-weblibrate-limitts) |
| Pending submissions per user | 10 | Same file, Submission brakes |
| Page and API cache lifetimes | The cache table | [`.claude/rules/web.md`, Page data cache](../.claude/rules/web.md#page-data-cache-weblibdata-cachets) |
| Backend connections per web pod | 4 lanes (`DMOZDB_POOL_SIZE`, 1 to 16); a request is refused when every lane has been stuck for 4 s | `web/lib/dmoz-client.ts` |
| Backend unavailable | `503`, `Retry-After: 30`, `no-store` | `web/lib/page-status.ts` |
| Web drain | 10 s preStop, 25 s drain, 40 s grace | `deployment/base/web.yaml`, `web/server-entry.ts` |
| Backend shutdown grace | 300 s | `deployment/base/statefulset.yaml` |
| Backend startup allowance | 1 hour (1200 probes, 3 s apart) | Same |
| Backend settings that differ from the defaults | cache 256 MB, 4 threads, scratch slab 128 MiB each, checkpoint and snapshot every 3600 s, verifier every 30 days | Same |
| Crawl delay | 5 s | `web/static/robots.txt` |
| MCP replicas | 1; sessions are in memory and not shared | `deployment/base/mcp.yaml` |

## 8. Known gaps

- **One backend replica.** Every restart is a partial outage of about a minute, or about 15 minutes of no search
  if the derived snapshot is not restored.
- **No per-visitor rate limiting.** The shared load balancer and the Traefik NodePort service do not preserve
  client addresses. The fix is in the infrastructure repository (source preservation on the load balancer and
  `externalTrafficPolicy: Local` on Traefik) and is not done. The per-address limits in the code switch on by
  themselves once real addresses arrive.
- **A stranger can lock one account's sign-in for ten minutes** by failing its password ten times.
- **No scheduled backup and no rehearsed restore.**
- **No log aggregation and no metrics history.** Logs die with the pod; `kubectl top` shows only the present.
- **Admin "run verifier" and "rebuild index" read the whole store for about 15 minutes.** They run on the
  maintenance worker, not a request thread, but the scan competes for the disk and the page cache. They need a typed
  confirmation, but nothing stops an admin from starting one at a busy time. A backend told to stop during a scan
  finishes the scan first; one that outlasts the pod's 300 s grace period is killed and recovers from the WAL at boot,
  without a derived snapshot.
- **The storage engine holds about 220 MiB more memory than it needs.** Fixed in an unreleased zigstore change.
- **There is no timely uptime alarm.** The monitor's report was exercised on 2026-11-29 (a drill opened issue #54
  and the next run closed it), but GitHub runs the schedule hours apart and an issue is its only alert. An
  external uptime checker requesting `/healthz/backend` every few minutes would close this; it needs an account.
- **Network policies are not enforced.** The cluster's CNI is flannel; the policies in
  `deployment/base/networkpolicy.yaml` are intent only. The real boundary is ClusterIP services and the backend's
  `DMOZDB_TRUSTED` list.
