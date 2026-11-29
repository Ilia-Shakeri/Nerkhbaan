# Redis data safety and deploy runbook

<!-- delivery-docs:2.8.16 -->
> مرور سند: ۲۸اکتبر۲۰۲۶؛ منبع/سند **۲.۸.۱۶**، آخرین نصبِ پذیرفته **۲.۸.۱۵**. راهنما؛ وضع جاری در نقشه. عددها، شکست‌ها و قبولی‌های قدیم، شاهد تازه نیستند. [نقشهٔ جاری و فلوچارت](project-completion-roadmap-fa.md) · [فهرست سندها](documentation-index-fa.md).

This project uses compose `redis` with AOF persistence.
Keep data safe by avoiding destructive cleanup by default.

## Why Redis is not optional

Redis holds the distributed refresh leases, the per-provider request budgets,
the WebSocket fan-out and the persistence outbox. It is not a cache you can drop
and degrade gracefully around: with Redis down, price refreshes are suspended
and the API reports `degraded`. Stored values keep serving; new ones do not
arrive.

## Memory policy

The eviction policy is `noeviction` on purpose. Evicting a budget counter or an
outbox entry would silently lose writes, so the deployment prefers to fail
loudly instead.

That makes `used_memory` an operational signal, not a curiosity:

```bash
docker compose exec redis redis-cli info memory | grep -E 'used_memory_human|maxmemory_human'
```

Alert at 80% of `REDIS_MAXMEMORY` (default `384mb`, `24mb` in the single-instance deployment).
The short volatility history is bounded by `PRICING_SHORT_HISTORY_RETENTION_HOURS`
(6) and `PRICING_SHORT_HISTORY_MAX_ENTRIES` (240) per instrument. Durable history
lives in TimescaleDB.

The transient `pricing:event-stream` also has a limit, `PRICING_EVENT_STREAM_MAXLEN`
(2,000 by default and 1,000 in the single-instance deployment). The pricing runner
trims this stream to that limit before its first refresh after start or Redis
reconnection. It leaves `pricing:persistence-stream`, including pending writes,
intact. Keep `noeviction` and the container's memory reserve in place.

## Normal deploy (safe)

Use the checked application deploy script with the reviewed checkout and private runtime inputs.
It retains PostgreSQL, Redis, backup, ingress and monitoring containers/volumes, runs migration
explicitly and replaces API replicas with healthy overlap. It does not pull, build or recreate
infrastructure. Initial stack creation and Redis recovery remain separate manual operations:

```bash
export RELEASE_DIR="/opt/Nerkhbaan/.releases/${REVIEWED_COMMIT:?Set the reviewed full commit}"
COMPOSE_PROJECT_NAME=nerkhbaan \
COMPOSE_ENV_FILE=/opt/Nerkhbaan/.env \
COMPOSE_OVERRIDE_FILE="$RELEASE_DIR/runtime.override.json" \
DEPLOY_IMAGE_MANIFEST=/run/nerkhbaan/reviewed-images.json \
DEPLOY_READINESS_URL="${DEPLOY_READINESS_URL:?Set the reviewed target HTTPS readiness URL}" \
OPERATOR_EVIDENCE_PATH=/run/nerkhbaan/operator-gates.json \
sh "$RELEASE_DIR/scripts/deploy-nerkhbaan-prod.sh"
```

See [release operations](release-operations.md#4-target-deployment) for the image manifest and
compatibility gates. Missing/unhealthy data services stop deployment; they are never repaired
automatically. A partial failure preserves surviving replicas and needs baseline reconciliation.
If backend and frontend are healthy, no recovery actions are needed.

## Redis startup check logic (current behavior)

- `docker-compose.yaml` and `docker-compose.prod.yaml` check every base RDB and base/incremental AOF file under `/data` and `/data/appendonlydir`.
- If any persisted file is unreadable, Redis exits with an error.
- This keeps `/data` untouched and prevents silent data-loss startup paths.

## Recovery path when Redis fails (data important)

If Redis fails with a format error:

```bash
docker compose -f docker-compose.prod.yaml logs -f redis --tail 120
```

Check the active volume name:

```bash
docker volume ls | grep redis
```

Validate the AOF file from a safe temporary container:

```bash
docker run --rm --name redis-aof-check \
  -v <redis_volume_name>:/data \
  redis:7.4-alpine \
  sh -lc 'for f in /data/appendonlydir/*.base.rdb /data/*.base.rdb; do [ ! -f "$f" ] || redis-check-rdb "$f"; done'
```

If corruption is confirmed, do a backup of current volume **before any cleanup**:

```bash
mkdir -p /opt/Nerkhbaan/backups/redis
docker run --rm \
  -v nerkhbaan_redis_data:/data \
  -v /opt/Nerkhbaan/backups/redis:/backup \
  alpine:3 \
  sh -lc 'tar -czf /backup/redis-data-$(date +%F_%H%M%S).tar.gz -C /data .'
```

Do not reset from this runbook. Restore the checked archive into a new volume, validate it, then switch volumes during a maintenance window with explicit data-owner approval.

After reset, monitor readiness:

```bash
docker compose -f docker-compose.prod.yaml logs -f redis --tail 80
```

## Recommended daily workflow

1. Check `git status --short` and resolve tracked server edits.
2. Run the deploy with a current `OPERATOR_EVIDENCE_PATH`.
3. If one service is unhealthy, inspect only that service log first.
4. Keep Redis recovery manual only; do not auto-delete data on normal deploy.

Use the reviewed application deployment inputs above for each release. Keep the checkout,
runtime override and image manifest fixed during the run and retain the private receipt.


## Initial-delivery capacity, 2026-11-24

The single-instance plan uses `REDIS_MAXMEMORY=24mb` within the unchanged 48 MiB container cap. Its former 16 MiB data cap rejected security-rate writes while the process was healthy, causing sign-in HTTP 503. No eviction policy was relaxed and no data was flushed. A stopped-volume backup, the same fixed image and data volume, a Redis-only recreation, and successful public administrator sign-in/out were verified. `check_single_compose.py` now requires at least half the container budget for runtime overhead. See [the dated deployment receipt](ui-deployment-2026-11-24-fa.md) for the incident and backup boundaries. The generic 384mb startup default above applies to other plans, not this bounded initial plan.
