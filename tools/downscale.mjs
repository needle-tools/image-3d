import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import sharp from 'sharp';
import {decodeCapture} from './webp-package.mjs';
import {encodeContainer} from './export.mjs';
import {measureDensity} from './density.mjs';
import {BOX_FACE_AXES} from './gltf/box-impostor-face-axes.js';

const padding = 2;
const byte = value => Math.max(0, Math.min(255, Math.round(value)));
const linear = value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
const srgb = value => value <= .0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - .055;
const linearBytes = Float64Array.from({length: 256}, (_, i) => linear(i / 255));

function decodeNormal(x, y) {
	x = x * 2 - 1;
	y = y * 2 - 1;
	const z = 1 - Math.abs(x) - Math.abs(y);
	if (z < 0) [x, y] = [(1 - Math.abs(y)) * Math.sign(x || 1), (1 - Math.abs(x)) * Math.sign(y || 1)];
	const length = Math.hypot(x, y, z);
	return [x / length, y / length, z / length];
}

function encodeNormal(x, y, z) {
	const length = Math.abs(x) + Math.abs(y) + Math.abs(z);
	if (!length) return [.5, .5];
	x /= length;
	y /= length;
	if (z < 0) [x, y] = [(1 - Math.abs(y)) * Math.sign(x || 1), (1 - Math.abs(x)) * Math.sign(y || 1)];
	return [x * .5 + .5, y * .5 + .5];
}

// Pack each view independently, retaining a full gutter at the new resolution.
function packViews(entries, size) {
	const pack = density => {
		const views = entries.map(entry => ({...entry, w: Math.max(4, Math.ceil(entry.width * density)), h: Math.max(4, Math.ceil(entry.height * density))}));
		views.sort((a, b) => b.h - a.h || b.w - a.w || a.order - b.order);
		let x = 0, y = 0, row = 0;
		for (const view of views) {
			const w = view.w + padding * 2, h = view.h + padding * 2;
			if (w > size || h > size) return null;
			if (x + w > size) { x = 0; y += row; row = 0; }
			if (y + h > size) return null;
			view.target = [x + padding, y + padding, view.w, view.h];
			x += w;
			row = Math.max(row, h);
		}
		return views;
	};
	let low = 0, high = size / Math.max(...entries.map(entry => Math.max(entry.width, entry.height))), best = pack(0);
	if (!best) throw Error('Atlas is too small for the captured views and gutters.');
	// Use physical face dimensions and the capture's minimum tile size. Scaling
	// old pixel rectangles changes density when packing and padding are rounded.
	for (let i = 0; i < 24; i++) {
		const middle = (low + high) / 2, result = pack(middle);
		if (result) { low = middle; best = result; } else high = middle;
	}
	return best;
}

/**
 * Downsample decoded capture textures per view, before encoding the result.
 * @param {{pages:{size:number,emission:boolean}[],batches:object[],appearance?:string}} metadata
 * @param {{rgb:Buffer,geometry:Buffer,shading?:Buffer|null,size:number,width:number,emission:boolean}[]} sourcePages
 * @param {number} maxSize
 */
export function downscalePackedPages(metadata, sourcePages, maxSize) {
	if (!Number.isInteger(maxSize) || maxSize < 16) throw Error('Atlas size must be an integer of at least 16 pixels.');
	const data = structuredClone(metadata);
	const packedPages = [];
	for (const [index, page] of data.pages.entries()) {
		const n = page.size;
		const size = Math.min(n, maxSize);
		const source = sourcePages[index];
		if (size === n) {
			packedPages.push(source);
			continue;
		}
		const baked = data.appearance === 'baked';
		const {rgb: color, geometry, shading} = source;
		const colorWidth = n * (page.emission ? 2 : 1), width = size * (page.emission ? 2 : 1);
		const rgb = Buffer.alloc(width * size * 3), depth = Buffer.alloc(size * size * 6), material = baked ? null : Buffer.alloc(size * size * 18);
		const batches = data.batches.filter(batch => batch.page === index);
		const boxes = batches.flatMap(batch => batch.boxes);
		const entries = new Map();
		for (const batch of batches) for (const box of batch.boxes) for (const [face, rect] of box.v.entries()) {
			const {right, up, normal} = BOX_FACE_AXES[face];
			const extent = axis => box.h.reduce((sum, half, i) => sum + Math.abs(axis[i]) * half * 2, 0);
			const cutoff = batch.blend ? 1 / 255 : batch.cutoff;
			if (!entries.has(rect.join(','))) entries.set(rect.join(','), {rect, width: extent(right), height: extent(up), depth: extent(normal), order: entries.size, cutoff});
			else entries.get(rect.join(',')).cutoff = Math.min(entries.get(rect.join(',')).cutoff, cutoff);
		}
		const rectangles = [...entries.values()].map(entry => entry.rect);
		const views = packViews([...entries.values()], size);
		const references = new Map(rectangles.map(rect => [rect.join(','), boxes.flatMap(box => box.v.flatMap((view, face) => view.join(',') === rect.join(',') ? [{box, face}] : []))]));
		const channel = (bytes, atlasSize, x, y, c) => bytes[((y + Math.floor(c / 3) * atlasSize) * atlasSize * 3 + x + c % 3 * atlasSize) * 3];
		for (const {rect: [sx, sy, sw, sh], target: [tx, ty, tw, th], width: faceWidth, height: faceHeight, depth: faceDepth, cutoff} of views) {
			let min = 65535, max = 0;
			const depthAt = (x, y) => { const at = (y * n * 2 + x) * 3; return geometry[at] * 256 + geometry[at + 1]; };
			// Transparent texels can retain captured depth. Filter visibility before
			// choosing donors so an invisible surface never gains its neighbours' alpha.
			const supported = (x, y) => {
				if (x < sx || x >= sx + sw || y < sy || y >= sy + sh) return false;
				const at = (y * n * 2 + x) * 3;
				return geometry[at + 2] > 127 && geometry[at + n * 3] / 255 >= cutoff;
			};
			const gradient = (x, y, dx, dy) => {
				const d = depthAt(x, y), slopes = [];
				if (supported(x + dx, y + dy)) slopes.push(depthAt(x + dx, y + dy) - d);
				if (supported(x - dx, y - dy)) slopes.push(d - depthAt(x - dx, y - dy));
				// Consistent slopes can be steep. A depth discontinuity must not be
				// extrapolated as a plane into a neighbouring surface.
				if (slopes.length === 2 && Math.abs(slopes[0] - slopes[1]) <= tolerance) return (slopes[0] + slopes[1]) / 2;
				const slope = slopes.sort((a, b) => Math.abs(a) - Math.abs(b))[0] ?? 0;
				return Math.abs(slope) <= tolerance ? slope : 0;
			};
			const tolerance = Math.max(4, 65535 * Math.max(faceWidth / sw, faceHeight / sh) / faceDepth);
			for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
				const left = sx + x * sw / tw, right = sx + (x + 1) * sw / tw;
				const top = sy + y * sh / th, bottom = sy + (y + 1) * sh / th;
				const colors = new Float64Array(page.emission ? 6 : 3), scalars = [0, 0, 0], normal = [0, 0, 0];
				const px = (left + right) / 2, py = (top + bottom) / 2;
				let cx = 0, cy = 0, nearest = Infinity, footprintOpacity = 0;
				// Integrate visibility over the footprint before applying the contour
				// threshold. A single sample aliases cutouts and misses thin details.
				for (let v = Math.floor(top); v < Math.ceil(bottom); v++) for (let u = Math.floor(left); u < Math.ceil(right); u++) {
					if (!supported(u, v)) continue;
					const weight = Math.max(0, Math.min(right, u + 1) - Math.max(left, u)) * Math.max(0, Math.min(bottom, v + 1) - Math.max(top, v));
					footprintOpacity += geometry[(v * n * 2 + u) * 3 + n * 3] * weight;
					const distance = (u + .5 - px) ** 2 + (v + .5 - py) ** 2;
					if (weight > 0 && distance < nearest) { nearest = distance; cx = u; cy = v; }
				}
				// Resolve exact half coverage consistently despite footprint roundoff.
				const alpha = byte(footprintOpacity / ((right - left) * (bottom - top)) + 1e-8);
				if (!Number.isFinite(nearest) || alpha / 255 < cutoff) continue;
				const center = (cy * n * 2 + cx) * 3, d = depthAt(cx, cy), support = geometry[center + 2] / 255;
				const dx = gradient(cx, cy, 1, 0), dy = gradient(cx, cy, 0, 1);
				// Evaluate the selected surface at the destination ray, rather than
				// retaining the source grid position. Four supporting samples keep
				// this interpolation inside the surface instead of extending its edge.
				const x0 = Math.floor(px - .5), y0 = Math.floor(py - .5);
				let continuous = true;
				for (let v = y0; v <= y0 + 1; v++) for (let u = x0; u <= x0 + 1; u++) {
					if (!supported(u, v) || Math.abs(depthAt(u, v) - d - dx * (u - cx) - dy * (v - cy)) > tolerance) continuous = false;
				}
				const projectedDepth = continuous ? Math.max(0, Math.min(65535, Math.round(d + dx * (px - cx - .5) + dy * (py - cy - .5)))) : d;
				let coverage = 0;
				for (let v = Math.floor(top); v < Math.ceil(bottom); v++) for (let u = Math.floor(left); u < Math.ceil(right); u++) {
					const weight = Math.max(0, Math.min(right, u + 1) - Math.max(left, u)) * Math.max(0, Math.min(bottom, v + 1) - Math.max(top, v));
					const g = (v * n * 2 + u) * 3, donorSupport = geometry[g + 2] / 255, surfaceWeight = weight * donorSupport;
					// Material filtering stays on the selected surface, allowing its local
					// depth slope while excluding occluded leaves and other depth layers.
					if (!supported(u, v) || Math.abs(depthAt(u, v) - d - dx * (u - cx) - dy * (v - cy)) > tolerance) continue;
					coverage += surfaceWeight;
					for (let c = 0; c < colors.length; c++) colors[c] += linearBytes[color[(v * colorWidth + u + Math.floor(c / 3) * n) * 3 + c % 3]] * weight;
					if (!baked) {
						const vector = decodeNormal(channel(shading, n, u, v, 0) / 255 / donorSupport, channel(shading, n, u, v, 1) / 255 / donorSupport);
						for (let c = 0; c < 3; c++) {
							normal[c] += vector[c] * surfaceWeight;
							scalars[c] += channel(shading, n, u, v, c + 2) * weight;
						}
					}
				}
				const g = ((ty + y) * size * 2 + tx + x) * 3;
				depth[g] = projectedDepth >> 8;
				depth[g + 1] = projectedDepth & 255;
				depth[g + 2] = byte(support * 255);
				depth[g + size * 3] = alpha;
				if (depth[g + 2]) { min = Math.min(min, projectedDepth); max = Math.max(max, projectedDepth); }
				for (let c = 0; c < colors.length; c++) rgb[((ty + y) * width + tx + x + Math.floor(c / 3) * size) * 3 + c % 3] = byte(srgb(colors[c] / coverage * support) * 255);
				if (!baked) {
					const oct = encodeNormal(...normal), values = [oct[0] * support * 255, oct[1] * support * 255, ...scalars.map(value => value / coverage * support)];
					for (let c = 0; c < values.length; c++) {
						const at = ((ty + y + Math.floor(c / 3) * size) * size * 3 + tx + x + c % 3 * size) * 3;
						material.fill(byte(values[c]), at, at + 3);
					}
				}
			}
			// Extend only depth into empty neighbours; occupancy remains unchanged.
			for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
				const g = ((ty + y) * size * 2 + tx + x) * 3;
				if (depth[g + 2]) continue;
				for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
					if (x + dx < 0 || x + dx >= tw || y + dy < 0 || y + dy >= th) continue;
					const donor = g + (dy * size * 2 + dx) * 3;
					if (depth[donor + 2]) { depth[g] = depth[donor]; depth[g + 1] = depth[donor + 1]; break; }
				}
			}
			const planes = [[rgb, width, 1, page.emission ? 2 : 1], [depth, size * 2, 1, 2], ...(!baked ? [[material, size * 3, 2, 3]] : [])];
			for (const [bytes, stride, rows, columns] of planes) for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
				for (let y = -padding; y < th + padding; y++) for (let x = -padding; x < tw + padding; x++) {
					if (x >= 0 && x < tw && y >= 0 && y < th) continue;
					const at = ((ty + y + row * size) * stride + tx + x + column * size) * 3;
					const donor = ((ty + Math.max(0, Math.min(th - 1, y)) + row * size) * stride + tx + Math.max(0, Math.min(tw - 1, x)) + column * size) * 3;
					bytes.copy(bytes, at, donor, donor + 3);
				}
			}
			for (const {box, face} of references.get([sx, sy, sw, sh].join(','))) {
				box.v[face] = [tx, ty, tw, th];
				box.d.splice(face * 2, 2, min, max);
			}
		}
		page.size = size;
		packedPages.push({size, width, emission: page.emission, rgb, geometry: depth, shading: material});
	}
	return {data, pages: packedPages};
}

/** Downsample native capture textures without filtering across views or packed channels. */
export async function downscaleCapture(input, maxSize) {
	const {data: inputData, images} = decodeCapture(input);
	if (inputData.pages.some(page => page.format || page.images.some(i => !/^image\/(png|webp|jpeg|avif)$/.test(images[i].mime)))) throw Error('Downscale a native capture before optional GPU compression.');
	if (inputData.pages.every(page => maxSize >= page.size)) throw Error('Target atlas must be smaller than at least one source atlas.');
	const sourcePages = [];
	for (const page of inputData.pages) {
		const [rgb, geometry, shading] = await Promise.all(page.images.map(i => sharp(images[i].bytes).removeAlpha().raw().toBuffer()));
		sourcePages.push({rgb, geometry, shading, size: page.size, emission: page.emission, width: page.size * (page.emission ? 2 : 1)});
	}
	const {data, pages} = downscalePackedPages(inputData, sourcePages, maxSize);
	data.downscale = {method: 'surface-footprint-v3', sourceSizes: inputData.pages.map(page => page.size)};
	const output = [];
	for (const [index, {size, width, rgb, geometry, shading}] of pages.entries()) {
		const original = inputData.pages[index];
		const planes = [[rgb, width, size], [geometry, size * 2, size]];
		if (shading) planes.push([shading, size * 3, size * 2]);
		const encoded = size === original.size ? original.images.map(i => images[i]) : await Promise.all(planes.map(async ([bytes, w, h]) => ({
			mime: 'image/png',
			bytes: await sharp(bytes, {raw: {width: w, height: h, channels: 3}}).png({compressionLevel: 9}).toBuffer(),
		})));
		data.pages[index].images = encoded.map(image => {output.push(image); return output.length - 1;});
	}
	data.display = measureDensity(data.batches, pages);
	data.images = output.map(image => ({mime: image.mime, bytes: image.bytes.length}));
	return encodeContainer(data, output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [input, output, size] = process.argv.slice(2);
	if (!input || !output || !size) throw Error('Usage: node tools/downscale.mjs capture.i3d output.i3d atlas-size');
	await writeFile(output, await downscaleCapture(await readFile(input), Number(size)));
}
