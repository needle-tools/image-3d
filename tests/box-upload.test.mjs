import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {NodeIO} from '@gltf-transform/core';
import {cubeFixture} from '../tools/fixture.mjs';
import {NeedleBoxImpostorExtension} from '../tools/gltf/box-impostor-extension.js';
import {convertBoxImpostor, isBoxImpostorGlb} from '../tools/box-upload.mjs';
import {decodeCapture} from '../tools/webp-package.mjs';

test('converts a box-impostor GLB to a smaller Image3D WebP with its source poster', async () => {
  const io = new NodeIO().registerExtensions([NeedleBoxImpostorExtension]);
  const doc = await io.readBinary(await cubeFixture());
  const thumbnail = await sharp({
    create: {width: 256, height: 256, channels: 4, background: '#6083a1'},
  }).webp().toBuffer();
  doc.createTexture('Export poster').setMimeType('image/webp').setImage(thumbnail);
  Object.assign(doc.getRoot().getAsset(), {
    version: '2.1', minVersion: '2.0', thumbnail: doc.getRoot().listTextures().length - 1,
  });
  const output = await convertBoxImpostor(await io.writeBinary(doc), {atlasSize: 128, maxBytes: 4 * 1024 ** 2});
  const capture = decodeCapture(output.bytes);
  const {data, info} = await sharp(output.bytes).ensureAlpha().raw().toBuffer({resolveWithObject: true});
  const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4;
  for (const [channel, expected] of [96, 131, 161, 255].entries()) {
    assert.ok(Math.abs(data[center + channel] - expected) <= 3, 'The embedded poster should survive WebP compression');
  }
  assert.equal(capture.data.pages[0].size, 128);
  assert.equal(capture.data.batches[0].boxes.length, 1);
  assert.ok(output.bytes.length < 4 * 1024 ** 2);
});

test('classifies the default scene and declines a mixed mesh scene', async () => {
  const io = new NodeIO().registerExtensions([NeedleBoxImpostorExtension]);
  const source = await cubeFixture();
  assert.equal(isBoxImpostorGlb(source), true);
  const doc = await io.readBinary(source);
  const scene = doc.getRoot().listScenes()[0];
  const captured = scene.listChildren()[0].getMesh().listPrimitives()[0];
  const regular = doc.createPrimitive().setAttribute('POSITION', captured.getAttribute('POSITION'));
  scene.addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(regular)));
  assert.equal(isBoxImpostorGlb(await io.writeBinary(doc)), false);
});

test('renders a native poster when the box GLB has no embedded thumbnail', {timeout: 30000}, async () => {
  const output = await convertBoxImpostor(await cubeFixture(), {atlasSize: 128, maxBytes: 4 * 1024 ** 2});
  assert.equal(decodeCapture(output.bytes).data.pages[0].size, 128);
  const {channels} = await sharp(output.bytes).stats();
  assert.ok(channels[0].max > channels[0].min, 'Expected visible rendered content');
  assert.equal(channels[3].max, 255);
});

test('rejects an output budget smaller than the minimum capture', async () => {
  await assert.rejects(convertBoxImpostor(await cubeFixture(), {atlasSize: 64, maxBytes: 100}), /exceeds the output size limit/);
});
