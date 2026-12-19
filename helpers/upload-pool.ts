export const POOL_MAX_CONCURRENCY = 6;
export const POOL_MAX_BYTES = 96 * 1024 * 1024;

export interface PoolOptions {
	maxConcurrency?: number;
	maxBytes?: number;
}

/**
 * Runs `worker` over `items` with a cap on both the number of concurrent
 * workers and the total bytes they hold in memory. Items are taken smallest
 * first; an item larger than the byte cap runs alone. Worker errors are
 * collected, never thrown, so one failed file does not stop the others.
 */
export async function runPool<T>(
	items: T[],
	sizeOf: (item: T) => number,
	worker: (item: T) => Promise<void>,
	options: PoolOptions = {},
): Promise<{ item: T; error: unknown }[]> {
	const maxConcurrency = Math.max(1, options.maxConcurrency ?? POOL_MAX_CONCURRENCY);
	const maxBytes = Math.max(1, options.maxBytes ?? POOL_MAX_BYTES);
	const queue = items
		.map((item) => ({ item, size: Math.max(0, sizeOf(item) || 0) }))
		.sort((a, b) => a.size - b.size);
	const failures: { item: T; error: unknown }[] = [];
	let running = 0;
	let bytes = 0;

	return new Promise((resolve) => {
		const next = () => {
			if (!queue.length && !running) return resolve(failures);
			while (queue.length && running < maxConcurrency) {
				const head = queue[0]!;
				if (running && bytes + head.size > maxBytes) break;
				queue.shift();
				running++;
				bytes += head.size;
				Promise.resolve()
					.then(() => worker(head.item))
					.catch((error: unknown) => failures.push({ item: head.item, error }))
					.finally(() => {
						running--;
						bytes -= head.size;
						next();
					});
			}
		};
		next();
	});
}
