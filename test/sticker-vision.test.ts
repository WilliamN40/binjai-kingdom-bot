import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-vision-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const { sniffImageType, stickerPicture } = await import('../src/secretary/group.js');

const base = { width: 512, height: 512, type: 'regular' as const, file_unique_id: 'u' };

test('a plain sticker is used itself as a WebP picture', () => {
  const msg = { sticker: { ...base, file_id: 'STATIC', is_animated: false, is_video: false, file_size: 30_000 } };
  assert.deepEqual(stickerPicture(msg), { fileId: 'STATIC', mediaType: 'image/webp' });
});

test('an animated or video sticker is shown by its thumbnail', () => {
  const thumbnail = { file_id: 'THUMB', file_unique_id: 't', width: 128, height: 128, file_size: 5_000 };
  const animated = { sticker: { ...base, file_id: 'TGS', is_animated: true, is_video: false, thumbnail } };
  const video = { sticker: { ...base, file_id: 'WEBM', is_animated: false, is_video: true, thumbnail } };
  assert.equal(stickerPicture(animated)?.fileId, 'THUMB');
  assert.equal(stickerPicture(video)?.fileId, 'THUMB');
});

test('no picture for an animated sticker without a thumbnail, or a message without a sticker', () => {
  assert.equal(stickerPicture({ sticker: { ...base, file_id: 'TGS', is_animated: true, is_video: false } }), undefined);
  assert.equal(stickerPicture({}), undefined);
});

test('the real image type is read from the bytes', () => {
  assert.equal(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(sniffImageType(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1')), 'image/webp');
  assert.equal(sniffImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(sniffImageType(Buffer.from('GIF89a....', 'latin1')), 'image/gif');
  assert.equal(sniffImageType(Buffer.from('not an image')), undefined);
});
