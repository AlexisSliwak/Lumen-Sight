import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {createControlPlane} from '../app.js';
import {devicePage} from '../device-page.js';
import {ControlRepository, MemoryStatePersistence} from '../store.js';
import {registerOwner} from './control-fixtures.js';

const origin = 'https://studio.test/prefix';
const authorize = origin + '/api/v2/auth/device/authorize';

// Run the served script with only the form controls and transport it needs.
function openPage(html: string, send: (url: string, init: RequestInit) => Promise<Response>) {
  const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1];
  assert.ok(script);
  let focus = '';
  function codeInput(id: string, value: string) {
    return {
      value, invalid: false,
      focus() { focus = id; },
      setAttribute(name: string, value: string) { this.invalid = name === 'aria-invalid' && value === 'true'; },
      removeAttribute(name: string) { if (name === 'aria-invalid') this.invalid = false; },
      oninput() {},
      onblur() {},
    };
  }
  const device = codeInput('device', '1234-abcd');
  const email = {value: 'owner@example.test'};
  const password = {value: '  test password  '};
  const proof = codeInput('proof', '012 345');
  const form = {
    elements: {user_code: device, email, password, totp_code: proof},
    hidden: false,
    reset() { for (const input of Object.values(this.elements)) input.value = ''; },
    async onsubmit(_event: {preventDefault(): void}) { throw new Error('Missing form handler'); },
  };
  const fields = {disabled: true};
  const result = {textContent: ''};
  const title = {textContent: '', focus() { focus = 'title'; }};
  const error = {textContent: '', focus() { focus = 'error'; }};
  const codeError = {textContent: ''};
  const proofError = {textContent: ''};
  const nodes = {login: form, fields, result, title, error, 'code-error': codeError, 'proof-error': proofError};
  const document = {getElementById: (id: keyof typeof nodes) => nodes[id]};
  runInNewContext(script, {document, fetch: send, AbortSignal});
  const submit = async () => {
    let prevented = false;
    await form.onsubmit({preventDefault() { prevented = true; }});
    assert.ok(prevented, 'Never send a navigation request containing credentials');
  };
  return {device, email, password, proof, fields, form, error, codeError, proofError, result, title, submit, focus: () => focus};
}

test('the prefixed approval page submits one formatted code and clears the form only on confirmation', async t => {
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({repository, config: {
    host: '127.0.0.1', port: 0, publicUrl: origin + '/', environment: 'test',
    signingSecret: 'isolated-device-page-test-only', allowInMemoryDependencies: true,
  }});
  t.after(() => app.close());
  const owner = await registerOwner(app);
  const page = await app.inject({url: '/device'});
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(String(page.headers['content-security-policy']), /connect-src 'self'; form-action 'none'/u);
  assert.match(page.body, /<form [^>]*method="post"/u);
  assert.match(page.body, /<fieldset [^>]*disabled/u);
  assert.match(page.body, /<noscript>/u);
  assert.match(page.body, /<label for="device">Device code<\/label>\s*<input id="device" name="user_code" required/u);
  assert.match(page.body, /name="password" type="password" required autocomplete="current-password"/u);
  assert.match(page.body, /name="totp_code" type="password" required autocomplete="one-time-code"/u);
  assert.match(page.body, /<input id="proof"[^>]*aria-describedby="proof-help"/u);
  assert.match(page.body, /<small id="proof-help">.*?<span id="proof-error" role="alert"><\/span>\s*<\/small>/su);
  const start = await app.inject({method: 'POST', url: '/api/v2/auth/device/start'});
  const {user_code} = start.json<{user_code: string}>();
  const requests: Request[] = [];
  const ui = openPage(page.body, async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    const response = await app.inject({method: 'POST', url: new URL(url).pathname.slice('/prefix'.length),
      headers: {'content-type': request.headers.get('content-type') ?? ''}, payload: await request.text()});
    return new Response(response.body, {status: response.statusCode});
  });
  ui.device.value = ' ' + user_code.toLowerCase().replace('-', ' ') + ' ';
  ui.password.value = 'correct horse battery staple';
  ui.proof.value = owner.recoveryCode.toLowerCase().replaceAll('-', ' ');
  const pending = ui.submit();
  assert.ok(ui.fields.disabled);
  assert.match(ui.result.textContent, /Checking/u);
  assert.ok(!ui.password.value && !ui.proof.value);
  await ui.submit();
  await pending;
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.url, authorize);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.ok(ui.form.hidden && ui.fields.disabled);
  assert.ok(Object.values(ui.form.elements).every(field => !field.value));
  assert.equal(ui.focus(), 'title');
  assert.match(ui.title.textContent, /approved/u);
  assert.match(ui.result.textContent, /Finish sign-in.*terminal/u);
  assert.equal(repository.read(state => state.refreshSessions.length), 1, 'No new browser session');
  assert.ok(repository.read(state => state.deviceAuthorizations[0]?.userId));
});

test('leaving the device field checks the code locally without trapping focus or submitting', () => {
  let requests = 0;
  const ui = openPage(devicePage(authorize), async () => {
    requests++;
    return Response.json({approved: true});
  });
  ui.device.value = '';
  ui.device.onblur();
  assert.ok(!ui.device.invalid && !ui.codeError.textContent);
  ui.device.value = '1234-abcz';
  ui.device.onblur();
  assert.ok(ui.device.invalid);
  assert.match(ui.codeError.textContent, /8 characters/u);
  assert.equal(ui.focus(), '');
  ui.device.value = ' 00ab cdef ';
  ui.device.oninput();
  assert.ok(!ui.device.invalid && !ui.codeError.textContent);
  ui.device.onblur();
  assert.equal(ui.device.value, '00AB-CDEF');
  assert.equal(ui.focus(), '');
  assert.equal(requests, 0);
});

test('mistyped codes stay local and a correction preserves password spaces and leading zeroes', async () => {
  const requests: RequestInit[] = [];
  const ui = openPage(devicePage(authorize), async (_url, init) => {
    requests.push(init);
    return Response.json({approved: true});
  });
  for (const value of ['   ', '1234-abc', '1234-abcde', '1234-abcz', '12-34abcd', '1234--abcd']) {
    ui.device.value = value;
    await ui.submit();
    assert.equal(requests.length, 0);
    assert.ok(ui.device.invalid && !ui.fields.disabled);
    assert.match(ui.codeError.textContent, /8 characters/u);
    assert.equal(ui.focus(), 'device');
  }
  ui.device.value = '1234abcd';
  ui.device.oninput();
  assert.ok(!ui.device.invalid && !ui.codeError.textContent);
  await ui.submit();
  assert.equal(requests.length, 1);
  assert.ok(requests[0]?.signal);
  const body: unknown = JSON.parse(String(requests[0].body));
  assert.deepEqual(body, {user_code: '1234-ABCD', email: 'owner@example.test',
    password: '  test password  ', totp_code: '012345'});
  assert.ok(ui.form.hidden);
});

test('a mistyped second factor costs no attempt and keeps the password for correction', async () => {
  const requests: RequestInit[] = [];
  const ui = openPage(devicePage(authorize), async (_url, init) => {
    requests.push(init);
    return Response.json({approved: true});
  });
  for (const value of ['   ', '01234', '0123456', '01234O', 'ABCD-1234', '01234-56789-ABCDE-1234',
    '01234-56789-ABCDE-12345F', '01234-56789-ABCDE-1234G', '0123-456789-ABCDE-12345']) {
    ui.proof.value = value;
    await ui.submit();
    assert.equal(requests.length, 0);
    assert.equal(ui.focus(), 'proof');
    assert.ok(ui.proof.invalid && !ui.fields.disabled);
    assert.match(ui.proofError.textContent, /6 digits.*4 groups of 5/u);
    assert.doesNotMatch(ui.proofError.textContent, /01234|56789|1234|password/u);
    assert.equal(ui.password.value, '  test password  ');
    assert.equal(ui.proof.value, value);
  }
  ui.proof.value = ' 000 007 ';
  ui.proof.oninput();
  assert.ok(!ui.proof.invalid && !ui.proofError.textContent);
  await ui.submit();
  assert.equal(requests.length, 1);
  const body: unknown = JSON.parse(String(requests[0]?.body));
  assert.deepEqual(body, {user_code: '1234-ABCD', email: 'owner@example.test',
    password: '  test password  ', totp_code: '000007'});
  assert.ok(ui.form.hidden && !ui.password.value && !ui.proof.value);
});

test('whole recovery codes work as issued or pasted without separators', async () => {
  const canonical = '00ABC-12345-ABCDE-67890';
  for (const value of [canonical, ' 00abc12345abcde67890 ', '00abc-12345-abcde-67890']) {
    let body: unknown;
    const ui = openPage(devicePage(authorize), async (_url, init) => {
      body = JSON.parse(String(init.body));
      return Response.json({approved: true});
    });
    ui.proof.value = value;
    await ui.submit();
    assert.deepEqual(body, {user_code: '1234-ABCD', email: 'owner@example.test',
      password: '  test password  ', totp_code: canonical});
    assert.ok(ui.form.hidden && !ui.password.value && !ui.proof.value);
  }
});

test('rejected and uncertain requests stay retryable without echoing secrets or claiming success', async () => {
  for (const [status, expected] of [
    [401, /email and password/u], [404, /expired/u], [409, /Another account/u], [429, /Wait a minute/u],
    [503, /before trying again/u], [200, /before trying again/u], [204, /before trying again/u],
    [0, /before trying again/u],
  ] as const) {
    let requests = 0;
    const ui = openPage(devicePage(authorize), async () => {
      requests++;
      if (requests > 1) return Response.json({approved: true});
      if (!status) throw new Error('secret transport detail');
      if (status === 204) return new Response(null, {status});
      return Response.json({approved: status === 200 ? 'true' : true, message: 'secret server detail'}, {status});
    });
    await ui.submit();
    assert.equal(requests, 1);
    assert.ok(!ui.form.hidden && !ui.fields.disabled);
    assert.equal(ui.device.value, '1234-ABCD');
    assert.equal(ui.email.value, 'owner@example.test');
    assert.ok(!ui.password.value && !ui.proof.value);
    const badCode = status === 404 || status === 409;
    assert.equal(ui.focus(), badCode ? 'device' : 'error');
    if (badCode) ui.device.onblur();
    assert.match(badCode ? ui.codeError.textContent : ui.error.textContent, expected);
    assert.doesNotMatch(ui.error.textContent + ui.codeError.textContent + ui.result.textContent,
      /secret|1234-ABCD|owner@|test password|012345/u);
    ui.device.value = 'abcd-1234';
    ui.device.oninput();
    ui.password.value = 'new proof';
    if (!status) {
      ui.proof.value = '12345';
      await ui.submit();
      assert.equal(requests, 1);
      assert.ok(ui.proof.invalid);
      assert.match(ui.error.textContent, /recovery code may already have been used/u);
    }
    ui.proof.value = '123456';
    ui.proof.oninput();
    await ui.submit();
    assert.equal(requests, 2);
    assert.ok(ui.form.hidden && !ui.error.textContent && !ui.codeError.textContent);
  }
});
