-- VM resource stats, sampled by the gateway process with each benchmark snapshot.
--
-- All nullable: rows written before this, and snapshots from a host that cannot
-- report a figure (no /proc, no statfs), simply have no value and chart as a gap.

ALTER TABLE gateway_benchmarks ADD COLUMN host_cpu_percent REAL;
ALTER TABLE gateway_benchmarks ADD COLUMN host_load1 REAL;
ALTER TABLE gateway_benchmarks ADD COLUMN host_mem_percent REAL;
ALTER TABLE gateway_benchmarks ADD COLUMN host_mem_used_mb INTEGER;
ALTER TABLE gateway_benchmarks ADD COLUMN host_mem_total_mb INTEGER;
ALTER TABLE gateway_benchmarks ADD COLUMN host_disk_percent REAL;
ALTER TABLE gateway_benchmarks ADD COLUMN process_rss_mb INTEGER;
