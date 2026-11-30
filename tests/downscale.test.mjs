import assert from 'node:assert/strict';
import test from 'node:test';
import {cubeFixture} from '../tools/fixture.mjs';
import {readBoxSource, packPage} from '../tools/export.mjs';
import {downscalePackedPages} from '../tools/downscale.mjs';

async function fixture(options) {
	const source = await readBoxSource(await cubeFixture(options));
	const pages = source.pages.map(packPage);
	return {pages, metadata: {version: 1, pages: pages.map(({size, emission}) => ({size, emission})), batches: source.batches}};
}

test('downscaling retains a captured depth and filters materials on that surface', async () => {
	const {metadata, pages} = await fixture();
	const page = pages[0], n = page.size;
	for (const box of metadata.batches[0].boxes) for (const [sx, sy, sw, sh] of box.v) {
		for (let y = sy; y < sy + sh; y++) for (let x = sx; x < sx + sw; x++) {
			const near = (x + y) % 2 === 0, depth = near ? 6000 : 50000, g = (y * n * 2 + x) * 3;
			page.geometry[g] = depth >> 8;
			page.geometry[g + 1] = depth & 255;
			page.rgb.set(near ? [255, 0, 0] : [0, 0, 255], (y * n + x) * 3);
		}
	}
	const {data, pages: [result]} = downscalePackedPages(metadata, pages, 128);
	for (const box of data.batches[0].boxes) for (const [sx, sy, sw, sh] of box.v) {
		for (let y = sy; y < sy + sh; y++) for (let x = sx; x < sx + sw; x++) {
			const g = (y * 256 + x) * 3, depth = result.geometry[g] * 256 + result.geometry[g + 1];
			assert.ok(depth === 6000 || depth === 50000, 'Depth must belong to a captured surface');
			assert.equal(result.geometry[g + 2], 255);
			assert.deepEqual([...result.rgb.subarray((y * 128 + x) * 3, (y * 128 + x) * 3 + 3)], depth === 6000 ? [255, 0, 0] : [0, 0, 255]);
		}
	}
});

test('cutout visibility uses the footprint rather than a single texel', async () => {
	const {metadata, pages} = await fixture();
	const originalMetadata = structuredClone(metadata);
	const n = pages[0].size;
	for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) pages[0].geometry[(y * n * 2 + x) * 3 + 2] = x % 3 !== 0 ? 255 : 0;
	const {data, pages: [result]} = downscalePackedPages(metadata, pages, 64);
	for (const [tx, ty, tw, th] of data.batches[0].boxes[0].v) {
		for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
			// The periodic mask covers two thirds of every sufficiently large
			// footprint, including those whose center falls in an empty stripe.
			assert.equal(result.geometry[((ty + y) * 128 + tx + x) * 3 + 2], 255);
		}
	}
	assert.deepEqual(metadata, originalMetadata, 'Input metadata must remain unchanged');
});

test('translucent subpixel details retain their average opacity', async () => {
	const {metadata, pages} = await fixture({opacity: 128});
	const n = pages[0].size;
	for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
		const g = (y * n * 2 + x) * 3;
		pages[0].geometry[g + 2] = x % 4 === 0 ? 255 : 0;
		pages[0].geometry[g + n * 3] = x % 4 === 0 ? 128 : 0;
	}
	const {data, pages: [result]} = downscalePackedPages(metadata, pages, 64);
	for (const [tx, ty, tw, th] of data.batches[0].boxes[0].v) {
		let opacity = 0;
		for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
			const g = ((ty + y) * 128 + tx + x) * 3;
			assert.equal(result.geometry[g + 2], 255, 'Subpixel strips must remain represented');
			opacity += result.geometry[g + 64 * 3];
		}
		assert.ok(Math.abs(opacity / (tw * th) - 32) <= 1, 'Quarter coverage at half opacity should average to one eighth opacity');
	}
});

test('invisible captured depths cannot acquire opacity from neighbouring surfaces', async () => {
	const {metadata, pages} = await fixture();
	const page = pages[0], n = page.size;
	for (const box of metadata.batches[0].boxes) for (const [sx, sy, sw, sh] of box.v) {
		for (let y = sy; y < sy + sh; y++) for (let x = sx; x < sx + sw; x++) {
			const g = (y * n * 2 + x) * 3, visible = x % 3 !== 0;
			const depth = visible ? 40000 : 6000;
			page.geometry[g] = depth >> 8;
			page.geometry[g + 1] = depth & 255;
			page.geometry[g + n * 3] = visible ? 255 : 0;
		}
	}
	const {data, pages: [result]} = downscalePackedPages(metadata, pages, 64);
	for (const box of data.batches[0].boxes) for (const [sx, sy, sw, sh] of box.v) {
		for (let y = sy; y < sy + sh; y++) for (let x = sx; x < sx + sw; x++) {
			const g = (y * 128 + x) * 3;
			assert.equal(result.geometry[g + 2], 255);
			assert.equal(result.geometry[g] * 256 + result.geometry[g + 1], 40000, 'Only visible donor depths may own the filtered texel');
		}
	}
});

test('sloped surfaces are reconstructed at destination texel centers', async () => {
	const {metadata, pages} = await fixture({depth: (u, v) => .3 + .2 * u + .1 * v});
	const {data, pages: [result]} = downscalePackedPages(metadata, pages, 64);
	for (let face = 0; face < 6; face++) {
		const [sx, sy, sw, sh] = metadata.batches[0].boxes[0].v[face];
		const [tx, ty, tw, th] = data.batches[0].boxes[0].v[face];
		for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
			const u = (2 + (x + .5) * sw / tw - .5) / 79;
			const v = (2 + (y + .5) * sh / th - .5) / 79;
			const expected = Math.round((.3 + .2 * u + .1 * v) * 65535), g = ((ty + y) * 128 + tx + x) * 3;
			assert.ok(Math.abs(result.geometry[g] * 256 + result.geometry[g + 1] - expected) <= 2, 'The planar surface should not snap to the source texel grid');
		}
	}
});

test('packs physical face dimensions with the capture layout and fixed gutters', async () => {
	const {metadata, pages} = await fixture();
	const {data} = downscalePackedPages(metadata, pages, 128);
	// Reference 128px capture layout for half extents [.6, .8, .4]. The
	// source fixture deliberately uses square tiles for these rectangular faces.
	assert.deepEqual(data.batches[0].boxes[0].v, [
		[96, 2, 29, 58], [2, 64, 29, 58], [35, 64, 43, 29],
		[82, 64, 43, 29], [2, 2, 43, 58], [49, 2, 43, 58],
	]);
});
