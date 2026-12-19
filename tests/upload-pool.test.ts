import { describe, expect, it } from 'vitest';
import { runPool } from '../helpers/upload-pool';

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe('runPool', () => {
	it('never exceeds the concurrency or byte limits and runs every item', async () => {
		const sizes = [5, 40, 10, 30, 20, 1, 60, 15, 25, 35];
		let running = 0;
		let bytes = 0;
		let maxRunning = 0;
		let maxBytes = 0;
		const done: number[] = [];
		const failures = await runPool(
			sizes,
			(size) => size,
			async (size) => {
				running++;
				bytes += size;
				maxRunning = Math.max(maxRunning, running);
				maxBytes = Math.max(maxBytes, bytes);
				await tick();
				running--;
				bytes -= size;
				done.push(size);
			},
			{ maxConcurrency: 3, maxBytes: 70 },
		);
		expect(failures).toEqual([]);
		expect(done.sort((a, b) => a - b)).toEqual([...sizes].sort((a, b) => a - b));
		expect(maxRunning).toBeLessThanOrEqual(3);
		expect(maxBytes).toBeLessThanOrEqual(70);
	});

	it('runs an item larger than the byte limit alone', async () => {
		let running = 0;
		let sawCompany = false;
		await runPool(
			[1, 2, 500, 3],
			(size) => size,
			async (size) => {
				running++;
				if (size === 500 && running > 1) sawCompany = true;
				await tick();
				if (size === 500 && running > 1) sawCompany = true;
				running--;
			},
			{ maxConcurrency: 4, maxBytes: 100 },
		);
		expect(sawCompany).toBe(false);
	});

	it('collects failures without stopping the other items', async () => {
		const done: string[] = [];
		const failures = await runPool(
			['a', 'bad', 'c'],
			() => 1,
			async (item) => {
				if (item === 'bad') throw new Error('nope');
				done.push(item);
			},
			{ maxConcurrency: 1 },
		);
		expect(done).toEqual(['a', 'c']);
		expect(failures.map((failure) => failure.item)).toEqual(['bad']);
	});

	it('resolves for an empty list', async () => {
		expect(await runPool([], () => 0, async () => {})).toEqual([]);
	});
});
