# Operate a demo host

Run commands from the repository root. For a first installation see [deployment](deployment.md). Check [configuration](configuration.md) before changing a running service.

## Host access policy

Inbound filtering runs on the host with the iptables-nft backend. It does not
rely on an unverified provider firewall. The canonical rules and systemd unit
are [demo-access-firewall.sh](../scripts/host/demo-access-firewall.sh) and
[demo-access-firewall.service](../scripts/host/demo-access-firewall.service). The
host installs them as `/usr/local/sbin/demo-access-firewall` (root, mode 0700)
and `/etc/systemd/system/demo-access-firewall.service` (root, mode 0644). The
tracked `demo-access-firewall.service` orders application of both address
families before network configuration, the SSH socket and Docker start.
Keep both installed copies identical to the copies in this repository.

`INPUT` enters `DEMO-INPUT`: allow loopback, established/related traffic,
TCP 22/80/443, ICMP and ICMPv6, and IPv4 DHCP replies from UDP 67 to 68 on
`eth0`; drop invalid traffic and all other inbound traffic. ICMPv6 includes
neighbor discovery required for IPv6 connectivity. Outbound policy is unchanged.
Postgres and Redis publish only on IPv4 loopback, not public interfaces.

Docker DNAT traffic traverses `DOCKER-USER` and `DEMO-FORWARD`. The policy
returns established/related traffic and traffic not arriving on `eth0` to Docker's
own rules. New TCP ingress on `eth0` is allowed to continue only when the
conntrack **original destination port** is 22, 80 or 443; other forwarded ingress
is dropped. Matching the original port covers published ports even when Docker
rewrites their destination. Docker remains responsible for its remaining
forwarding and NAT rules. The script preserves unrelated rules and policies.

SSH uses key authentication on TCP 22, including root key login, with
`PasswordAuthentication no`, `KbdInteractiveAuthentication no`,
`X11Forwarding no`, `AllowTcpForwarding no` and `MaxAuthTries 3`.
Verify effective settings with `sshd -T`; do not infer them from a single file.

Use a root Bash shell on the Linux host and keep an independent SSH session
and console access available. Check that the public interface is `eth0` and
that you use TCP 22 for SSH. Start with either an existing enabled, working
installation or neither file and no demo rules. Save the current state and
test the recovery command first:

```bash
rollback=$(mktemp -d /root/demo-firewall.XXXXXXXX)
(
  set -eu
  test -d "$rollback"
  iptables-save > "$rollback/before.v4"
  ip6tables-save > "$rollback/before.v6"
  if [ -e /usr/local/sbin/demo-access-firewall ] || [ -e /etc/systemd/system/demo-access-firewall.service ]; then
    systemctl is-enabled --quiet demo-access-firewall.service
    cp -p /usr/local/sbin/demo-access-firewall "$rollback/old-script"
    cp -p /etc/systemd/system/demo-access-firewall.service "$rollback/old-unit"
  fi
  cat > "$rollback/revert" <<'EOF'
set -eu
cd "$(dirname "$0")"
if [ -f old-script ]; then
  install -o root -g root -m 0700 old-script /usr/local/sbin/demo-access-firewall
  install -o root -g root -m 0644 old-unit /etc/systemd/system/demo-access-firewall.service
  systemctl daemon-reload
  systemctl restart demo-access-firewall.service
else
  if [ -x /usr/local/sbin/demo-access-firewall ]; then /usr/local/sbin/demo-access-firewall remove; fi
  if [ -f /etc/systemd/system/demo-access-firewall.service ]; then systemctl disable --now demo-access-firewall.service; fi
fi
EOF
  sh "$rollback/revert"
  echo "Recovery tested in $rollback"
)
```

Check the old service and rules again if replacing an installation. Stop on
any failure. From the same shell in the deployment checkout, arm a 15-minute
timer before changing either file:

```bash
(
  set -eu
  test -s "$rollback/revert"
  systemd-run --unit=demo-fw-rollback --on-active=15min /bin/sh "$rollback/revert"
  systemctl is-active --quiet demo-fw-rollback.timer
  install -o root -g root -m 0700 scripts/host/demo-access-firewall.sh /usr/local/sbin/demo-access-firewall
  install -o root -g root -m 0644 scripts/host/demo-access-firewall.service /etc/systemd/system/demo-access-firewall.service
  systemctl daemon-reload
  systemctl enable demo-access-firewall.service
  systemctl restart demo-access-firewall.service
)
```

The service runs `/usr/local/sbin/demo-access-firewall apply`. The script
validates both families before changing either one. For immediate recovery
run `sh "$rollback/revert"`. On a first installation this removes the owned
rules and disables the service, leaving the files for inspection. To remove
a working policy deliberately, run `systemctl disable --now demo-access-firewall.service`
and `/usr/local/sbin/demo-access-firewall remove`. Never flush the global ruleset.

Before the timer expires, run the checks below and compare `iptables-save`
and `ip6tables-save` with the saved files for unrelated changes. Confirm
a fresh SSH login, external HTTPS and readiness, TCP 22 and 443, closed
dependency ports and TCP 80 while the certificate challenge listener is
active. When the domain serves IPv6, test that path separately. Only after
those checks pass, cancel the pending timer with
`systemctl stop demo-fw-rollback.timer`. Check that rollback did not already
run and verify the installed files and service again. Repeat the checks
after the next host restart.

Read-only host verification. The `cmp` checks need a host checkout that includes
`scripts/host/` and both files installed at the paths above; a deployment does
not install them. A successful oneshot service does not prove its rules are
still installed, so check the jumps in both address families as well:

```bash
systemctl is-enabled --quiet demo-access-firewall.service
systemctl is-active --quiet demo-access-firewall.service
sudo iptables -C INPUT -j DEMO-INPUT
sudo iptables -C DOCKER-USER -j DEMO-FORWARD
sudo ip6tables -C INPUT -j DEMO-INPUT
sudo ip6tables -C DOCKER-USER -j DEMO-FORWARD
cmp scripts/host/demo-access-firewall.sh /usr/local/sbin/demo-access-firewall
cmp scripts/host/demo-access-firewall.service /etc/systemd/system/demo-access-firewall.service
sudo iptables -S DEMO-INPUT
sudo iptables -S DOCKER-USER
sudo iptables -S DEMO-FORWARD
sudo ip6tables -S DEMO-INPUT
sudo ip6tables -S DOCKER-USER
sudo ip6tables -S DEMO-FORWARD
sudo sshd -T | grep -E '^(passwordauthentication|kbdinteractiveauthentication|x11forwarding|allowtcpforwarding|maxauthtries|pubkeyauthentication|permitrootlogin|port) '
```

## Backups and recovery

For the standard deployment, run a backup nightly and before migrations or
host maintenance. No scheduler is installed automatically. As root in the
clean deployment checkout with a regular `.env`, the intended Git revision
running and both data services healthy, run:

```bash
bash scripts/host/verify-backup.sh --create
```

This writes a new private directory under `/root/.maintenance-backups` and
verifies it into a sibling directory ending in `-result`. It uses
`pg_dump -Fc`, `pg_dumpall --globals-only`, Redis `SAVE` and a copy of the
certificate volume, `.env` and Git revision. `SAVE` blocks Redis while it
writes. The snapshots are sequential. For a common recovery point, stop
writers first (`docker compose -f docker-compose.yml stop app`), then start
them again after capture (`docker compose -f docker-compose.yml start app`).
Avoid certificate renewal or deployments during capture. Save any external
configuration separately.

Keep both directories together with the matching source and image, encrypted
off-host. A suggested rotation is seven nightly sets and four weekly sets.
Keep the last verified recovery point until its replacement passes. Remove
expired copies from every location. These archives include visitor data, role
credentials and private keys.

### Recover on a fresh Linux host

Use trusted backups only. Verify authenticity independently before restoring
SQL or configuration. Retain the old host and volumes offline. Copy the pair
back to the original absolute paths, set `backup` to the backup directory,
and check out the revision printed by
`tar -xOzf "$backup/configuration.tgz" revision`. Use a fresh checkout with
no `.env`, no exported configuration overrides and no existing Compose
volumes for this project. Keep traffic off the new host during recovery.

```bash
bash scripts/host/verify-backup.sh --restore-empty "$backup"
```

This checks the saved hashes, restores `.env` and certificates, applies the
role dump to the initialized cluster and restores the database. It renames
the initial empty database to `empty_before_restore`. Redis loads the RDB and
builds the append-only files before the regular service starts. The command
then runs the isolated check below into `$backup-restored`. Require
`full_restore_check=passed` and all three `current_source_*` matches. On
failure, keep the partial recovery isolated and retry with fresh paths and
volumes after diagnosis. Check certificate validity and account for deletions,
revoked sessions and key rotations since the backup before restoring access.

Load the saved app image under its original tag or rebuild it from that exact
checkout with `docker compose -f docker-compose.yml build app`. Start the app
with its normal migration and health checks, then test the restored host
using its public name (override local DNS for the test). Resume certificate
renewal once that domain points to the host.

```bash
docker compose -f docker-compose.yml up --no-build -d --wait app
node scripts/deployment-smoke.mjs https://your-domain.example
docker compose -f docker-compose.yml up -d certbot
```

### Backup restore verification

On the Linux Docker host, from the deployment checkout, run:

```bash
bash scripts/host/verify-backup.sh /absolute/backup-directory /absolute/new-private-result-directory
```

The backup directory must contain regular, non-symlink `database.dump` (a
PostgreSQL custom-format archive), `roles.sql` (the matching global roles dump),
`redis.rdb` and `configuration.tgz`. Use a new absolute result directory with no
symlink components. Python 3, Bash, GNU coreutils and Docker Compose are required.
The procedure reads the healthy running Postgres and Redis container image IDs,
uses those exact local images with `--pull never`, and verifies the source
containers remain healthy. It does not change the live database or Redis data.
Run it with enough host headroom for a 512 MiB Postgres verifier and a 256 MiB
Redis verifier; each is limited to 150 seconds and runs with `--network none`.

Postgres restores `roles.sql` with `ON_ERROR_STOP` and the database with
`pg_restore --exit-on-error --create`, preserving owners and ACLs. It compares
restored table counts and exact COPY payloads against the archive, so a zero
exit status on its own does not count as a passing restore. The checker accepts
lower-case application table names with optional double quotes and a simple
database identifier; unfamiliar dump shapes fail closed. Redis must load the RDB
into an isolated server and account for every checked key as loaded or expired
at load. Temporary database files, COPY payloads and role hashes stay in
container tmpfs; containers are removed on exit. Roles are compared by SHA-256
digests produced inside the query pipeline, never by retained password-hash
files. Memberships between two PostgreSQL-owned `pg_` roles are excluded from
the source comparison because initdb assigns their grantor to its bootstrap
administrator. Every membership involving an application role remains in the
comparison.

A zero exit with `full_restore_check=passed` creates `result.json` in the private
result directory. It records image IDs, backup file checksums, UTC times, table
counts, Redis counts and comparisons against the current source. Current source
counts, ownership or roles may differ from an older backup; inspect those
booleans separately from archive restoration and decide whether the recovery
point is acceptable. The configuration archive is checksummed but not restored
by this database check. Record separate configuration/certificate recovery
coverage before maintenance. A failure or missing `result.json` is incomplete;
retain the private result directory and investigate rather than treating it as
a successful restore. Detailed restore-step logs remain in container tmpfs and
are destroyed on exit because database errors can echo credential statements.
The retained outer stderr files may therefore be empty even when a restore fails.

Result directories are mode 0700 and files mode 0600. Keep the latest successful
record and records for retained backup sets; remove superseded evidence under
the backup retention policy. They contain aggregate table counts, ownership
metadata and role digests, not passwords or password hashes. Protect the original
roles backup as credential material. Do not copy its content into logs or tickets.
Offline validation: `python3 -m unittest discover -s test/host -v`.

## Maintenance restart

A host restart interrupts all app replicas, Postgres and Redis together. Reserve
an outage window with the operator before restarting for installed kernel or
system-library updates. These steps run in Bash on the Linux deployment host,
from its existing checkout. Record the chosen host, window, expected downtime,
operator and recovery deadline in the private maintenance record.

Before requesting execution approval:

1. Confirm provider-console access works for this host and identify the person
   who can use it if SSH does not return. Confirm how to select the previously
   working installed kernel in its boot menu. Do not assume console access or a
   usable previous kernel is available.
2. Verify the backup record: Postgres backup time and location, Redis persistence
   and backup coverage, and recoverable deployment configuration and certificates.
   Confirm the required recovery point and the last successful restore check.
   Docker volumes alone are persistence, not a backup. If recovery evidence is
   missing, stop and arrange backup/restore preparation before the outage.
3. Capture the current kernel, pending restart markers, installed boot files,
   service state, volume names, replica count and immutable image identities.
   Keep this inventory private; do not print container environment variables or
   `.env` contents. Confirm the expected next kernel from the installed boot
   configuration; the restart marker alone does not identify what will boot.

```bash
uname -r
uptime
systemctl --failed
systemctl is-enabled docker
systemctl is-active docker
if [ -f /var/run/reboot-required ]; then cat /var/run/reboot-required; fi
if [ -f /var/run/reboot-required.pkgs ]; then cat /var/run/reboot-required.pkgs; fi
ls -l /boot/vmlinuz-* /boot/initrd.img-*
git rev-parse HEAD
git status --short
docker compose -f docker-compose.yml ps -a
for id in $(docker compose -f docker-compose.yml ps -a -q app postgres redis certbot); do
  docker inspect --format '{{.Name}} image={{.Config.Image}} digest={{.Image}} restart={{.HostConfig.RestartPolicy.Name}} running={{.State.Running}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id"
  docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$id"
done
```

Record the healthy running app count and image digest before proceeding; mixed
images or an unhealthy baseline need investigation first. Confirm the containers'
restart policies and Docker boot enablement will bring the existing stack back.
Keep the current image locally available. Save a private, persistent baseline on
the host before the restart. Set `MAINT_RECORD_DIR` to a new absolute directory
outside temporary storage, `MAINT_EXPECTED_REPLICAS` to the healthy app count and
`MAINT_EXPECTED_KERNEL` to the installed kernel selected for the next boot:

```bash
export MAINT_RECORD_DIR MAINT_EXPECTED_KERNEL MAINT_EXPECTED_REPLICAS
bash scripts/compose-health.sh baseline
```

If the app has no healthcheck, complete deployment recovery first.
Keep the successful baseline directory path in the private maintenance record;
a failed capture is incomplete and must not be used. A maintenance restart uses existing
containers; `scripts/deploy.sh` pulls source, builds, migrates and recreates app
replicas, so it is a separate deployment procedure.

The operator must explicitly approve the named host, outage window, recovery
plan and restart after reviewing this inventory. Only inside that approved
window, with console access ready and no deployment or data migration running,
start the following monitor on a separate external machine with Node and this
checkout. Set the confirmed public HTTPS origin and a new private output path:

```bash
node scripts/maintenance-monitor.mjs https://your-domain.example /private/path/readiness.json
```

Wait for the private capture to show successful `/readyz` samples before issuing
the restart. Keep the monitor running through SSH reconnects and failed host
postflight attempts; it is independent of those commands. It records every probe
start/end time and failure, saves after each sample, and stops after 30 minutes
with a non-success outcome if recovery is not completed. If the capture misses
the restart, do not restart again just to measure it. Then, on the approved
host:

```bash
sudo systemctl reboot
```

After SSH returns, compare `uname -r` with the planned kernel, review boot
errors, and require the restart marker to be absent. Keep raw journal output
private and redact sensitive content before sharing it. If the marker is still
there, find out why instead of deleting it. From the same checkout, set
`MAINT_RECORD_DIR` to the successful baseline directory and `MAINT_BASE_URL` to
the confirmed public HTTPS origin. Docker can still be activating after SSH
returns, so wait for it before checking the existing containers. The following
checks fail on any failed unit, wrong kernel/source/image, missing container or
unhealthy dependency:

```bash
export MAINT_RECORD_DIR MAINT_BASE_URL
bash scripts/compose-health.sh postflight
```

The postflight command must exit successfully, and the boot journal must be reviewed,
before pressing Enter in the still-running external monitor. Enter runs
`scripts/deployment-smoke.mjs`; a failed smoke keeps readiness sampling active
and permits another Enter after investigation. A successful smoke and another
successful `/readyz` probe are both required to finish the capture.

The smoke requires `/healthz` and the homepage to return 200, validates TLS
using Node's normal certificate checks, then requires a valid `/ws` upgrade with
the matching Origin and Sec-WebSocket-Accept. It closes that socket immediately;
it does not verify application subscriptions or reach every replica. The local
container health/count checks cover replicas separately. Record the observed
kernel, cleared restart state, service health, image comparison and external
smoke results before ending the maintenance window. Report the capture's last
successful, first failed, last failed and first recovered probe timestamps.
Outage windows come from sampled probe starts, so they bound the outage rather
than time it exactly. A capture that was interrupted or hit its deadline does
not show recovery; report the missing period as missing instead of estimating
it.

If the host misses the agreed recovery deadline or boots the wrong kernel, use
the provider console and the recorded boot recovery procedure. Select the
previously working installed kernel when appropriate; preserve boot error
messages and reassess the update before another attempt. Do not remove kernels
or restore data speculatively. If the host boots but dependencies or the app do
not recover, inspect service/container logs first. An app-image rollback cannot
repair a failed kernel boot or restore a database. The automatic app rollback in
`scripts/deploy.sh` applies to its own deployment attempt; it is not invoked by
this restart and must not be used as an unattended host-recovery action.

## Host sampling

Use bounded, read-only observations for an on-demand review of the demo
deployment. Identify the host, observation window and private evidence location
before running commands. Record UTC start/end times, kernel, CPU count, RAM,
application image IDs and replica count with each window. Keep credentials,
peer addresses, board names and user content out of the evidence; do not export
environment files, full container inspection output or raw application logs.

Use available history first. When fresh measurements would answer a concrete
question, take a five-minute window and, when useful, a comparable window under
different traffic. Record aggregate traffic beside resource measurements. Only
call a window high or low traffic after comparing it with the other; the time of
day is not enough. If traffic is flat or absent, say so; do not generate load to
create a peak. Repeat a check when investigating a problem or after a
deployment, capacity, security or network change. A running collection timer
only means samples exist, not that anyone has read them.

When sysstat already collects periodic history, retain that history and use the
same instrument for later comparisons. On the host, extract the available daily
files with the original sample intervals into a private directory:

```bash
set -o pipefail
umask 077
report=$(mktemp -d "${TMPDIR:-/tmp}/host-sysstat.XXXXXXXX") || exit
failed=0
for file in /var/log/sysstat/sa[0-9][0-9]; do
  test -f "$file" || continue
  name=$(basename "$file")
  if sadf -j "$file" -- -u -r -q -d -n DEV,EDEV,TCP,ETCP > "$report/$name.json"; then
    printf '%s exit=0\n' "$name"
  else
    status=$?
    failed=1
    printf '%s exit=%s incomplete=%s\n' "$name" "$status" "$report/$name.json"
  fi
done
printf 'private_capture=%s\n' "$report"
test "$failed" -eq 0
```

Check the date inside each file before selecting the review period; daily file
names are reused each month. Leave out the current day when comparing completed
days. Reject incomplete files, keep the interval durations and weight aggregate
means by them. Compare matching interfaces and devices, and treat restarts and
counter resets separately. Take each day's traffic high and low from the
physical interface and keep every tied timestamp. A high sample in a quiet week
is not representative peak demand; if the traffic never shows a real peak, write
that down. Ten-minute history and five-minute live windows are separate series:
keep both and do not compare one against the other.

On the Linux host, from the deployment checkout, record this compact inventory
at the start and end of each window. Execute the commands individually in a
Bash shell with `set -o pipefail`; immediately after each command or pipeline,
append `printf 'exit=%s\n' "$?"` to the private capture before running the next
command. This includes each sampler and external check below. A numeric line
from a failed pipeline must not be treated as a valid sample.

```bash
set -o pipefail
date -u +%Y-%m-%dT%H:%M:%SZ
uname -r
nproc
uptime
free -m
df -h / /var/lib/docker
df -i / /var/lib/docker
docker compose -f docker-compose.yml ps --format json
docker compose -f docker-compose.yml ps -q app | xargs -r docker inspect --format '{{.Name}} {{.Image}} {{.State.StartedAt}} {{.RestartCount}}'
ss -Htan state established '( sport = :443 )' | wc -l
cat /proc/pressure/cpu /proc/pressure/memory /proc/pressure/io
cat /proc/net/dev
date -u +%Y-%m-%dT%H:%M:%SZ
```

Retain each command's exit status; unavailable counters and permission failures
are missing measurements, not zero values. `/proc/net/dev` contains interface
totals, not peer addresses. Compare byte, packet, error and drop deltas over the
recorded elapsed time, keeping interfaces separate and accounting for resets.
The headerless `ss` count includes all established HTTPS connections, not only
WebSockets or distinct people. Compare equivalent windows on the same topology;
do not use that count as a useful-work total. Linux [pressure counters](https://docs.kernel.org/accounting/psi.html)
report stall percentages over 10/60/300 seconds and cumulative microseconds;
compare cumulative deltas for the recorded window. Use CPU `some`, since
system-level CPU `full` is undefined and its compatibility zero is not evidence
of no contention.

During each window, run these bounded samplers in separate host terminals so
their timestamps overlap. `iostat` requires an existing sysstat installation;
record its absence rather than installing packages as part of observation.
Use the same command/exit-status capture in each terminal.

```bash
TZ=UTC vmstat -w -t 5 61
```

```bash
TZ=UTC iostat -xz -t 5 61
```

Discard the first vmstat/iostat report, which summarizes time since boot.
At the start, midpoint and end of the window, capture container usage and
aggregate connections with:

```bash
set -o pipefail
date -u +%Y-%m-%dT%H:%M:%SZ
docker compose -f docker-compose.yml ps -q app postgres redis | xargs -r docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'
ss -Htan state established '( sport = :443 )' | wc -l
date -u +%Y-%m-%dT%H:%M:%SZ
```

CPU utilization, runnable/blocked work, swap activity and pressure counters
separate resource use from contention; device latency/queues and interface
error/drop deltas add storage and network context. Compare device utilization
with its actual capacity, and retain kernel/device error counts from available
host logs and counters. Write down which counters were unavailable. Low CPU or a
healthy container on its own does not mean the host is healthy.

`scripts/observe.sh` reads the deployed origin and scrape token from the first
running app replica. It connects over loopback, verifies TLS for the hostname
configured through `DOMAIN` and sends the token only to `/metrics`. It ignores
proxy settings and redirects. For a private CA, set `METRICS_CA_BUNDLE` to its
PEM bundle. Failed HTTP or TLS checks emit a diagnostic without credentials.

`scripts/observe.sh` remains a supplementary stress-run streamer. Its listener
metrics scrape can reach a different worker on each request under SO_REUSEPORT:
do not sum those samples or subtract successive counter values as fleet totals.
Use consistent per-worker collection with instance identity and reset handling
when calculating application rates. The host commands above do not scrape
application metrics or read credentials.

For an on-demand access and exposure check, record service states with
`systemctl --failed` and `systemctl is-active ssh docker unattended-upgrades`;
record installed/running kernel versions and `/var/run/reboot-required.pkgs`
when present. Inspect effective SSH authentication settings, privileged account
and authorized-key inventory, listening service bindings, host firewall policy
and the provider firewall policy through available authorized access. Keep only
policy decisions, aggregate counts and service bindings in the report; do not
export keys, login histories or raw logs. If a policy source cannot be reached,
record it as unknown instead of guessing. Compare allowed ports and identities
against the intended deployment, and make any changes as a separate step after
the check.

At each window's start and end, use an external workstation to run
`node scripts/deployment-smoke.mjs https://svelte-realtime-demo.lantean.io`
and check `/readyz` over HTTPS with normal certificate verification. Timestamp
the result and record failures alongside internal container readiness. The
smoke checks `/healthz`, the public page and the WebSocket upgrade; it opens a
short connection but does not create board data. Internal Unix-socket health
and the public TLS path are separate observations.

Keep the private report structured as: window metadata and traffic context;
per-resource utilization, saturation and errors; service/patch/access/exposure
state; external readiness; comparison with any matched window; missing data; and
what the review concluded. Store raw numeric samples alongside the summary so
the comparisons can be reproduced.

### Disk capacity checks

The operator running host builds or maintenance owns the capacity check. Check
weekly, before host builds and daily while a threshold is crossed. Record UTC
time, filesystem, used percentage, available bytes, inode usage and the command
exit statuses in a private maintenance record. Compare with the previous record;
a single reading is not a growth rate. Put the date of the next check in the
same record.

Planning starts at **75% used or less than 20 GiB available**. At **90% used or
less than 5 GiB available**, stop optional builds and investigate urgently.
These are review thresholds, not permission to delete data. The check below
prints the category and exits 1 for planning or 2 for urgent action:

```bash
bash scripts/host/check-disk-capacity.sh /
```

Attribute usage before proposing cleanup. These commands are read-only; run
with the privileges needed to read the directories and retain exit statuses:

```bash
docker system df -v
docker buildx du
sudo du -x -h --max-depth=1 /var/lib/containerd /var/lib/docker /var/log /root/.maintenance-backups
sudo journalctl --disk-usage
df -i /
```

Image and build-cache totals can share containerd snapshots, so do not add
reported reclaimable totals or promise that pruning one category frees their
sum. Propose separately approved cleanup with exact scope, retained rollback
images, backup retention and expected free-space range. Inspect the installed
`docker buildx prune --help` before choosing retention options; CLI flags differ
between versions. Include journal retention as a separate option. After any
approved cleanup, rerun the same measurements and record actual reclaimed space.

## Admin plane and probes

- `/healthz` is the zero-dependency liveness probe (200 OK while the event loop
  is responsive, even during transient PostgreSQL or Redis outages).
- `/readyz` is the drain-aware readiness probe: returns 503 immediately once
  graceful shutdown begins, otherwise checks PostgreSQL (including applied
  migrations) and Redis, and reports Jobs schema status without failing on it.
  Compose healthchecks and deployment cutovers gate on `/readyz`.
- `/__realtime/*` is the fail-closed admin plane (introspect snapshot, DLQ
  inspect + replay, lifeline metrics). Requests need `Authorization: Bearer
  $ADMIN_TOKEN`; with `ADMIN_TOKEN` unset every request is denied. The
  `/demos/ops` page renders the same introspect snapshot over the socket.

## Performance baseline

The demo's performance baseline is a lab measurement. The public demo collects
no field data from visitors, so there are no field percentiles to compare with.
Measured on 2026-12-12 with the production build of 70d6c77, served on
localhost by a Windows x64 workstation (Ryzen 9 9950X3D) to Chromium 160, with
no service worker or disk cache hits.

Home page: seven cold loads of `/` per profile, each opening and closing the
status panel, switching the theme twice and typing into the gallery search.
Nearest-rank median / p75 / max:

| Profile | LCP (ms) | Longest interaction (ms) | CLS |
| --- | --- | --- | --- |
| Desktop, 1440x900 | 176 / 188 / 192 | 32 / 40 / 56 | 0.0094 / 0.0094 / 0.0094 |
| Mobile: Pixel 7 emulation, 4x CPU slowdown, 150 ms latency, 1.6 Mbps down, 750 kbps up | 1232 / 1276 / 1292 | 168 / 240 / 296 | 0.0110 / 0.0110 / 0.0110 |

The interaction column is the longest Event Timing entry of each interaction
(16 ms threshold), the lab stand-in for INP.

Board: two local replicas with PostgreSQL and Redis, two participants on three
fresh boards per profile, 300 pointer moves per board at 10 Hz and 8 note
edits. Delay from the input on one page to the paint on the other,
nearest-rank median / p75 / p95 / max, and the time until the last cursor
position is painted:

| Receiving page | Cursor (ms) | Note edit (ms) | Last position, median / max (ms) |
| --- | --- | --- | --- |
| Desktop | 64.5 / 93.5 / 192.2 / 294.3 | 219.5 / 589.7 / 1330.4 / 1825.7 | 138 / 289 |
| Mobile emulation as above | 89.5 / 158.6 / 317.1 / 669.4 | 428.7 / 551.9 / 943.0 / 2167.2 | 169 / 190 |

Ceilings for a repeat under the same conditions, rounded above the observed
tails:

| Profile | Home LCP / interaction / CLS | Cursor p95 / max | Last position max | Note edit p95 / max |
| --- | --- | --- | --- | --- |
| Desktop | 225 ms / 64 ms / 0.011 | 230 / 350 ms | 350 ms | 1600 / 2200 ms |
| Mobile | 1500 ms / 350 ms / 0.013 | 380 / 800 ms | 230 ms | 1150 / 2600 ms |

Every cursor checkpoint, final position and edit must arrive. Investigate a
breach or a miss before repeating the run. The delays include browser
automation and inter-process overhead, not physical display latency, and come
from a small serial sample on a shared workstation: they are a reference for
comparing builds, not a service level.

## Field performance collection and exports

`node scripts/field-performance.mjs export.json` validates a local aggregate
export and writes its summary to stdout. Use this format for origin-wide
hard-navigation measurements from the canonical demo origin. Keep soft
navigations, laboratory runs and generated traffic out of field exports; mark
all local fixtures as `datasetKind: "test"`.

Keep collection disabled on the public demo. For an isolated test deployment,
setting `FIELD_PERFORMANCE_COLLECTION=1` at runtime
enables both the endpoint and the browser collector. The browser
uses native PerformanceObserver entries for LCP, INP and CLS and sends one
sample on pagehide or the first hidden transition. The request stays on the
same origin, omits cookies and referrers, and refuses redirects. All exports
from this test collector are labelled `test`. Redis retains only aggregate
counts and bucketed value distributions, for 32 days after the UTC day they
describe. No visitor or metric IDs, content, URLs, raw IPs or per-visit
timestamps are collected. Geography is always `unknown` until a trustworthy
classification source is configured. Collection across replicas shares the
same daily Redis aggregates.

Measurement starts after the collector loads on a visible document. It can
miss early interactions and includes in-app navigation through the first hide.
The collector drains pending entries before sending. It records the largest
[layout shift session](https://web.dev/articles/cls) and ranks the longest
event for each [interaction](https://web.dev/articles/inp). For INP it skips
one slowest interaction per 50 interactions. Browser coverage varies. The
[Event Timing threshold](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver/observe)
is 16 ms. Without a browser interaction count the rank uses observed interactions
only. If the required duration is unavailable or the page exceeds 1,024 observed
interactions, the collector reports a missing value. Interaction IDs stay in
page memory and are discarded on submission.

`POST /api/field-performance` accepts JSON samples of at most 16 KiB and reads
no further than that, whatever length the request declares. Samples are
anonymous and unauthenticated: anyone can submit one, so an export describes
what was submitted, not what browsers measured. Values are counted in fixed
server-side histogram buckets, so a segment stores the same finite set of
counters however many distinct values arrive, and an export reads a fixed set
of keys and fields. An exported distribution's `value` is the inclusive upper
bound of its bucket. The good and poor thresholds for LCP (2500/4000 ms), INP
(200/500 ms) and CLS (0.1/0.25) are bucket bounds, so a p75 read from the
buckets rates a segment the same as the exact value would. All replicas share
the same limits of 120 samples per minute and 20,000 per UTC day; neither limit
reserves a share per sender, so one sender can spend the entire daily budget and
displace genuine samples until 00:00 UTC. A refused
sample receives HTTP 429 with the remaining seconds until the next UTC minute
or midnight. Redis time selects the window and determines the retry interval.
The daily reset takes precedence when both limits are reached.

`GET /api/field-performance?date=YYYY-MM-DD` returns that UTC day's raw
aggregate export and accepts the same `X-Scrape-Token` protection as
`/metrics`. Collector 2.1.0 reads separate histograms so updated measurements
stay apart from earlier samples. Dates with only earlier aggregates return an
empty segment list. The minute and day admission counters remain shared with
2.0.0. Use a fresh isolated deployment when changing collectors.
The existing offline validator summarizes either a downloaded export or a
local fixture. Production collection stays off; the lab measurement under
[Performance baseline](#performance-baseline) is the demo's reference.

The schema has exactly these top-level fields:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `datasetKind` | `field` or `test`; copied unchanged into the report |
| `collectorVersion` | Exact three-part version of the measurement library |
| `window` | UTC dates `start` inclusive and `end` exclusive, `YYYY-MM-DD` |
| `coverage` | Nonempty arrays `device`, `connection`, `geography` |
| `segments` | One aggregate per collected dimension combination, no duplicates |

Device values are `desktop`, `mobile`, `tablet`, `unknown`. Connection values are
effective-connection categories `slow-2g`, `2g`, `3g`, `4g`, `unknown`, not measured
bandwidth. Geography values are continents `africa`, `asia`, `europe`,
`north-america`, `south-america`, `oceania`, `unknown`. Declare the intended
coverage before collection; unsupported or unavailable classification belongs
in `unknown`, never in a guessed category. The summary includes the Cartesian
product of the declared dimensions. An absent segment has null counts and p75;
its absence does not mean zero visits. Coverage describes the declared matrix,
not every visitor or device outside it.

Each segment contains its `device`, `connection`, `geography`, `navigationCount`
and `metrics` object with `lcp`, `inp`, `cls`. Each metric contains
`eligibleCount`, `missingCount` and `distribution`, a strictly increasing array
of `{ "value": number, "count": positiveInteger }`. Count one final metric per
eligible navigation; repeated callback updates must replace the earlier value
before aggregation, never add another sample. INP eligibility requires an
interaction and browser support. Do not turn ineligible or unreported metrics
into zero. `navigationCount` counts only the source's collected navigation
population; it does not estimate all origin traffic. Per metric, distribution
counts plus `missingCount` must equal `eligibleCount`, which cannot exceed
`navigationCount`. The report preserves all four counts, including the derived
ineligible count.

LCP and INP values are milliseconds; CLS is a unitless score. The summary takes
the value at rank `ceil(0.75 * sampleCount)` in the weighted distribution. It
does not average segment percentiles or mix metrics. Fewer than 20 observed
samples withhold p75 as `insufficient-samples`; zero observations use
`no-samples`. The exported function `summarizeFieldPerformance` accepts a higher
`minimumSamples` value. This floor limits small-group metric disclosure; it
does not establish statistical confidence or anonymize an export by itself.

Keep input files private. Store only aggregated, independent metric frequency
tables: no URLs, board names, content, visitor/session/metric IDs, raw IPs,
per-visit timestamps, browser fingerprints or attribution nodes. Unknown fields
at every level are rejected. Distributions are omitted from summaries. Files
larger than 5 MiB, invalid dates/counts and unknown dimensions are rejected;
CLI errors never echo their contents. The parser validates structure and
arithmetic only: every result says `sourceAuthenticity: "unverified"`. Source
review must establish real traffic, eligibility, deduplication, collection
window and retention separately before calling a report a field baseline.

This complete input is a synthetic format example, not a field measurement:

```json
{
  "schemaVersion": 1,
  "datasetKind": "test",
  "collectorVersion": "6.1.1",
  "window": { "start": "2026-10-01", "end": "2026-10-08" },
  "coverage": { "device": ["desktop", "mobile"], "connection": ["unknown"], "geography": ["unknown"] },
  "segments": [{
    "device": "desktop", "connection": "unknown", "geography": "unknown",
    "navigationCount": 20,
    "metrics": {
      "lcp": { "eligibleCount": 20, "missingCount": 0, "distribution": [{ "value": 1000, "count": 20 }] },
      "inp": { "eligibleCount": 0, "missingCount": 0, "distribution": [] },
      "cls": { "eligibleCount": 20, "missingCount": 0, "distribution": [{ "value": 0, "count": 20 }] }
    }
  }]
}
```

The desktop p75 values are 1000 ms, null and 0; mobile remains uncollected.
Keep the original aggregate export with its collection methodology in the
operator's private evidence storage so the arithmetic can be reproduced.
