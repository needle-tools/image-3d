import {downscalePackedPages} from './downscale.mjs';
import {measureDensity} from './density.mjs';
import {encodeContainer, lossless, packPage, readBoxSource} from './export.mjs';
import {createImagePackage} from './package-image.mjs';

const boxExtension = 'NEEDLE_box_impostor';

/** Test the mesh primitives in the scene used by the converter without decoding the GLB's binary data.
 * @param {Uint8Array} input */
export function isBoxImpostorGlb(input) {
	const glb = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
	if (glb.length < 20 || glb.toString('ascii', 0, 4) !== 'glTF') return false;
	const end = 20 + glb.readUInt32LE(12);
	if (end > glb.length || glb.readUInt32LE(16) !== 0x4e4f534a) return false;
	const json = JSON.parse(glb.toString('utf8', 20, end));
	if (!json.extensionsUsed?.includes(boxExtension)) return false;

	const visited = new Set();
	const nodes = [...(json.scenes?.[json.scene ?? 0]?.nodes ?? [])];
	let hasBox = false;
	for (const index of nodes) {
		if (visited.has(index)) continue;
		visited.add(index);
		const node = json.nodes?.[index];
		if (!node) return false;
		nodes.push(...(node.children ?? []));
		if (node.mesh === undefined) continue;
		const primitives = json.meshes?.[node.mesh]?.primitives;
		if (!primitives?.length || primitives.some(primitive => !primitive.extensions?.[boxExtension])) return false;
		hasBox = true;
	}
	return hasBox;
}

/** Package existing captured views as a static Image3D WebP. Atlas size is an upper bound.
 * @param {Uint8Array} input
 * @param {{atlasSize:number,maxBytes:number,poster?:Buffer,
 * browserOptions?:import('@playwright/test').LaunchOptions,runtime?:string,
 * decodeAtlas?:(bytes:Uint8Array)=>Promise<{data:Uint8Array,width:number,height:number}>}} options */
export async function convertBoxImpostor(input, {atlasSize, maxBytes, poster, browserOptions, runtime, decodeAtlas}) {
	if (!Number.isInteger(atlasSize) || atlasSize < 64) throw Error('Invalid Image3D atlas size.');
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error('Invalid Image3D output limit.');

	const source = await readBoxSource(input, {restPose: true, decodeAtlas});
	const packed = source.pages.map(packPage);
	const sourceMetadata = {
		version: 1,
		pages: packed.map(({size, emission}) => ({size, emission})),
		batches: source.batches,
	};
	const largestAtlas = Math.max(...packed.map(page => page.size));
	let size = Math.min(atlasSize, largestAtlas);
	while (true) {
		const {data, pages} = downscalePackedPages(sourceMetadata, packed, size);
		const images = [];
		for (const [index, {size, width, rgb, geometry, shading}] of pages.entries()) {
			const start = images.length;
			images.push(await lossless(rgb, width, size));
			images.push(await lossless(geometry, size * 2, size));
			images.push(await lossless(shading, size * 3, size * 2));
			data.pages[index].images = [start, start + 1, start + 2];
		}
		const capture = encodeContainer({
			...data,
			display: measureDensity(data.batches, pages),
			images: images.map(image => ({mime: image.mime, bytes: image.bytes.length})),
		}, images);
		// The capture is embedded in the WebP, so it must fit before rendering a poster.
		if (capture.length < maxBytes) {
			const result = await createImagePackage(capture, {poster: poster ?? source.thumbnail?.bytes, browserOptions, runtime});
			if (result.bytes.length <= maxBytes) return result;
		}
		if (size <= 64) throw Error('Image3D capture exceeds the output size limit.');
		size = Math.max(64, Math.floor(size / 2));
	}
}
