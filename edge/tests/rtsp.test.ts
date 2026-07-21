import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {isCameraAuthenticationDiagnostic} from '../services/camera-errors.js';
import {
  privateFfmpegInput,
  sanitizeFfmpegDiagnostic,
} from '../services/rtsp.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../tests/fixtures/${name}`, import.meta.url),
    'utf8',
  );
}

test('camera credentials are handed to FFmpeg through a private descriptor', () => {
  const address =
    "rtsp://operator:p%40ss@example.test/live/cam'era\r\noption bad yes";
  const descriptor = privateFfmpegInput(address, 'tcp');

  assert.match(descriptor, /^ffconcat version 1\.0\n/u);
  assert.match(descriptor, /option rtsp_transport tcp\n$/u);
  assert.equal(descriptor.includes('\r'), false);
  assert.equal(descriptor.includes('\noption bad yes'), false);
  assert.match(descriptor, /cam'\\''eraoption bad yes/u);
});

test('recorded RTSP authentication and malformed-stream diagnostics are redacted', () => {
  const address =
    'rtsp://operator:synthetic-password@192.0.2.44/private-stream';
  const authentication = fixture('rtsp-auth-failure.stderr.txt');
  assert.equal(isCameraAuthenticationDiagnostic(authentication), true);
  const redacted = sanitizeFfmpegDiagnostic(authentication, address);
  assert.doesNotMatch(redacted, /operator|synthetic-password|private-stream/u);
  assert.match(redacted, /\[camera-stream\]/u);

  const malformed = sanitizeFfmpegDiagnostic(
    fixture('rtsp-malformed-stream.stderr.txt'),
    address,
  );
  assert.match(malformed, /bad cseq|Invalid NAL unit/u);
  assert.equal(isCameraAuthenticationDiagnostic(malformed), false);
});
