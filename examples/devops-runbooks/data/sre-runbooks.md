# SRE & DevOps Incident Runbooks
Source: Self-authored operational runbooks for AI Framework
License: MIT

## Kubernetes CrashLoopBackOff Triage
1. Inspect the previous container logs using `kubectl logs <pod> --previous`.
2. Run `kubectl describe pod <pod>` and check the Last State exit code: exit 137 indicates OOMKilled (raise memory limits or inspect heap leak), exit 1 indicates application crash or missing env variable, exit 127 indicates missing binary.
3. Verify liveness and readiness probe timeouts do not kill slow cold-start containers.

## PostgreSQL Connection Pool Exhaustion
Symptoms: `FATAL: remaining connection slots are reserved` or elevated p99 query latency.
Mitigation: Inspect `pg_stat_activity` grouped by `state` and `application_name`. Terminate idle-in-transaction sessions older than 5 minutes. Route application traffic through PgBouncer in transaction pooling mode and cap per-service pool size to `(max_connections - 20) / service_replicas`.

## Zero-Downtime Database Schema Migrations
Follow the expand-and-contract pattern:
1. Expand: add nullable columns or new tables without locking reads/writes; create indexes `CONCURRENTLY`.
2. Dual-write and backfill in small batched transactions with sleep intervals.
3. Switch reads to the new schema after verifying row parity.
4. Contract: drop obsolete columns or triggers in a subsequent release.

## TLS Certificate Rotation Playbook
Monitor certificate expiration 30 days in advance. When using cert-manager or ACME, confirm DNS-01 or HTTP-01 challenge propagation and verify the secret's `tls.crt` chain with `openssl x509 -noout -dates`. Perform a rolling reload of ingress controllers and validate TLS 1.3 handshake from an external probe.
