jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {invoke: jest.fn(), onCaptureEvent: jest.fn()},
}));
import {decode, encode, randomId, hash, credentialsFor, platform} from '../src/platform';
import Native from '../specs/NativeLumenPlatform';
import {nativeFixture, flush} from './helpers';
test('binary codec handles empty and nonempty data canonically', () => {
  for (const bytes of [new Uint8Array(), new Uint8Array([0, 128, 255])])
    expect(decode(encode(bytes))).toEqual(bytes);
});
test.each(['Zg', 'Zg===', '%%%', 'Y Q==', 'YQ==\n', 'AA=A', '====', '-_8=', 'αAAA', 12, null])(
  'rejects malformed binary %p',
  (value) => expect(() => decode(value)).toThrow(),
);
test('requires zero unused bits for every final sextet with padding', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (const [index, char] of [...alphabet].entries()) {
    for (const [text, mask] of [['A' + char + '==', 15], ['AA' + char + '=', 3]] as const) {
      if (index & mask) expect(() => decode(text)).toThrow('Invalid binary encoding.');
      else expect(encode(decode(text))).toBe(text);
    }
  }
});
test('decoded bytes own their entire backing store and slice by value', () => {
  const bytes = decode('YQ==');
  const copy = bytes.slice();
  bytes[0] = 0;
  expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
  expect(copy).toEqual(Uint8Array.of(97));
});
test('native random identity must have exact length', async () => {
  const {native} = nativeFixture();
  native.invoke = async () => 'YQ==';
  await expect(randomId(native)).rejects.toThrow('identity');
});
test('native hashes must be lowercase SHA-256', async () => {
  const {native} = nativeFixture();
  native.invoke = async () => 'abc';
  await expect(hash(native, new Uint8Array())).rejects.toThrow('SHA-256');
});
test('credential operations stay behind the supplied native boundary', async () => {
  const {native} = nativeFixture();
  native.invoke = jest.fn(async () => null);
  const c = credentialsFor(native);
  expect(await c.read('key')).toBeNull();
  await c.write('key', 'value');
  await c.delete('key');
  expect(native.invoke).toHaveBeenCalledWith('credentials.write', {
    key: 'key',
    value: 'value',
  });
});

function captureSubscription(listener: (event: unknown) => void) {
  const remove = jest.fn();
  let emit: (value: string) => void = () => { throw new Error('Not subscribed'); };
  jest.mocked(Native.invoke).mockReset().mockResolvedValue('null');
  jest.mocked(Native.onCaptureEvent).mockImplementation(callback => {
    emit = callback;
    return {remove};
  });
  const unsubscribe = platform.subscribe(listener);
  return {emit, remove, unsubscribe};
}

test.each([false, true])('frame receipt releases native admission even if listener throws (%s)', throws => {
  const received: unknown[] = [];
  const {emit, unsubscribe, remove} = captureSubscription(event => {
    received.push(event);
    if (throws) throw new Error('Listener failed');
  });
  const frame = {type: 'frame', capture_id: 'pass', frame_id: 'frame', rgb_bytes: 'AQ=='};
  if (throws) expect(() => emit(JSON.stringify(frame))).toThrow('Listener failed');
  else emit(JSON.stringify(frame));
  expect(received).toEqual([frame]);
  expect(Native.invoke).toHaveBeenCalledWith('capture.acknowledgeFrame', JSON.stringify({capture_id: 'pass', frame_id: 'frame'}));
  unsubscribe();
  expect(remove).toHaveBeenCalledTimes(1);
});

test('status events do not release native frame admission', () => {
  const {emit} = captureSubscription(jest.fn());
  emit(JSON.stringify({type: 'status', state: 'capturing'}));
  expect(Native.invoke).not.toHaveBeenCalled();
});

test('failed receipt acknowledgement reports a capture-scoped terminal error', async () => {
  const listener = jest.fn();
  const {emit} = captureSubscription(listener);
  jest.mocked(Native.invoke).mockRejectedValueOnce(new Error('Native unavailable'));
  emit(JSON.stringify({type: 'frame', capture_id: 'pass', frame_id: 'frame'}));
  await flush();
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({type: 'status', state: 'error', capture_id: 'pass'}));
});
