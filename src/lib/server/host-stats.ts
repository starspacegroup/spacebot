/**
 * What the machine the gateway runs on is doing: CPU, memory, disk, load.
 *
 * Sampled by the gateway process and sent with each benchmark snapshot, so the
 * superadmin can see the VM's health beside the Discord connection's. The
 * arithmetic is kept apart from the reads so it can be tested without a host.
 */

export interface CpuTimes {
	idle: number;
	total: number;
}

export interface HostStats {
	host_cpu_percent: number | null;
	host_load1: number | null;
	host_mem_percent: number | null;
	host_mem_used_mb: number | null;
	host_mem_total_mb: number | null;
	host_disk_percent: number | null;
	process_rss_mb: number | null;
}

/** Percent busy between two cumulative CPU samples; null when there is nothing to compare. */
export function cpuPercent(previous: CpuTimes | null, current: CpuTimes): number | null {
	if (!previous) return null;
	const total = current.total - previous.total;
	const idle = current.idle - previous.idle;
	if (!(total > 0)) return null;
	return round1(clamp((1 - idle / total) * 100));
}

/** Percent of `total` that is in use, given what is `available`. */
export function usedPercent(available: number, total: number): number | null {
	if (!(total > 0) || !(available >= 0)) return null;
	return round1(clamp((1 - available / total) * 100));
}

/** Sum every core's counters into one sample. */
export function sumCpuTimes(
	cpus: Array<{ times: { user: number; nice: number; sys: number; idle: number; irq: number } }>
): CpuTimes {
	let idle = 0;
	let total = 0;
	for (const { times } of cpus) {
		idle += times.idle;
		total += times.user + times.nice + times.sys + times.idle + times.irq;
	}
	return { idle, total };
}

/** `MemAvailable` from /proc/meminfo, in bytes. It counts reclaimable cache as free, unlike os.freemem(). */
export function parseMemAvailable(meminfo: string): number | null {
	const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
	return match ? Number(match[1]) * 1024 : null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number) => Math.min(100, Math.max(0, n));
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

let lastCpu: CpuTimes | null = null;

/** Take a sample. Node/Bun only. Each figure is null if this host cannot supply it. */
export async function sampleHostStats(): Promise<HostStats> {
	const [os, fs] = await Promise.all([import('node:os'), import('node:fs')]);

	const stats: HostStats = {
		host_cpu_percent: null,
		host_load1: null,
		host_mem_percent: null,
		host_mem_used_mb: null,
		host_mem_total_mb: null,
		host_disk_percent: null,
		process_rss_mb: null,
	};

	try {
		const current = sumCpuTimes(os.cpus());
		stats.host_cpu_percent = cpuPercent(lastCpu, current);
		lastCpu = current;
	} catch {
		/* leave null */
	}

	try {
		stats.host_load1 = round1(os.loadavg()[0]);
	} catch {
		/* leave null */
	}

	try {
		const total = os.totalmem();
		let available = os.freemem();
		try {
			const fromProc = parseMemAvailable(fs.readFileSync('/proc/meminfo', 'utf8'));
			if (fromProc !== null) available = fromProc;
		} catch {
			/* not Linux; freemem() will do */
		}
		stats.host_mem_percent = usedPercent(available, total);
		stats.host_mem_total_mb = mb(total);
		stats.host_mem_used_mb = mb(total - available);
	} catch {
		/* leave null */
	}

	try {
		const disk = fs.statfsSync('/');
		stats.host_disk_percent = usedPercent(disk.bavail * disk.bsize, disk.blocks * disk.bsize);
	} catch {
		/* leave null */
	}

	try {
		stats.process_rss_mb = mb(process.memoryUsage().rss);
	} catch {
		/* leave null */
	}

	return stats;
}
