---
title: Grafana Dashboard Assets
layout: default
---

# Grafana Dashboard Assets

Import `spacebot-dashboard.json` into Grafana and connect it to metrics generated from SpaceBot logs/stats exports.

Suggested data sources:

- Cloudflare Logs or Logpush for HTTP and Worker telemetry.
- Sentry metrics for error rate and transaction timing.
- A scheduled exporter that converts `/api/v1/stats` and gateway benchmark history into Prometheus metrics.

## VM resource stats

The gateway process samples its own host (CPU, load, memory, disk, and its own RSS) and sends the figures with every benchmark snapshot. They are stored in `gateway_benchmarks` (`host_*` and `process_rss_mb`, all nullable) and charted on **Admin → Superadmin → Gateway** under "VM Resources", with the same range selector as the latency chart. Sampling lives in `src/lib/server/host-stats.ts`; memory uses `MemAvailable` from `/proc/meminfo` so reclaimable cache does not read as used. Anything a host cannot report is stored as null and charts as a gap, never as zero.
