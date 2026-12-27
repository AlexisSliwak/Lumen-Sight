import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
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
      value, invalid: false, inputMode: '', selected: false,
      focus() { focus = id; },
      select() { this.selected = true; },
      setAttribute(name: string, value: string) { this.invalid = name === 'aria-invalid' && value === 'true'; },
      removeAttribute(name: string) { if (name === 'aria-invalid') this.invalid = false; },
      oninput() {},
      onblur() {},
    };
  }
  const device = codeInput('device', '1234-abcd');
  const email = {value: 'owner@example.test'};
  const password = codeInput('password', '  test password  ');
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
  const proofLabel = {textContent: ''};
  const proofHint = {textContent: ''};
  const switchProof = {textContent: '', onclick() {}};
  const check = {hidden: true};
  const retry = {onclick() {}};
  const nodes = {login: form, fields, result, title, error, 'code-error': codeError, 'proof-error': proofError,
    'proof-label': proofLabel, 'proof-hint': proofHint, 'switch-proof': switchProof, check, retry};
  const document = {getElementById: (id: keyof typeof nodes) => nodes[id]};
  runInNewContext(script, {document, fetch: send, AbortSignal});
  const submit = async () => {
    let prevented = false;
    await form.onsubmit({preventDefault() { prevented = true; }});
    assert.ok(prevented, 'Never send a navigation request containing credentials');
  };
  return {device, email, password, proof, fields, form, error, codeError, proofError, result, title,
    proofLabel, proofHint, switchProof, check, retry, submit, focus: () => focus};
}

async function approvalFixture(t: TestContext) {
  const repository = new ControlRepository(new MemoryStatePersistence());
  const app = await createControlPlane({repository, config: {
    host: '127.0.0.1', port: 0, publicUrl: origin + '/', environment: 'test',
    signingSecret: 'isolated-device-page-test-only', allowInMemoryDependencies: true,
  }});
  t.after(() => app.close());
  const owner = await registerOwner(app);
  const start = await app.inject({method: 'POST', url: '/api/v2/auth/device/start'});
  assert.equal(start.statusCode, 201);
  const device = start.json<{device_code: string; user_code: string}>();
  return {app, repository, owner, device};
}

test('the prefixed approval page submits one formatted code and clears the form only on confirmation', async t => {
  const {app, repository, owner, device} = await approvalFixture(t);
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
  assert.match(page.body, /<input id="proof"[^>]*inputmode="numeric"/u);
  assert.match(page.body, /<button id="switch-proof" type="button" aria-controls="proof proof-help"/u);
  assert.match(page.body, /<section id="check" hidden>.*?Finish sign-in.*?terminal.*?<button id="retry" type="button"/su);
  assert.match(page.body, /<small id="proof-help">.*?<span id="proof-error" role="alert"><\/span>\s*<\/small>/su);
  const requests: Request[] = [];
  const ui = openPage(page.body, async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    const response = await app.inject({method: 'POST', url: new URL(url).pathname.slice('/prefix'.length),
      headers: {'content-type': request.headers.get('content-type') ?? ''}, payload: await request.text()});
    return new Response(response.body, {status: response.statusCode});
  });
  ui.device.value = ' ' + device.user_code.toLowerCase().replace('-', ' ') + ' ';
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
  assert.ok(ui.check.hidden);
  ui.retry.onclick();
  assert.ok(ui.form.hidden && ui.fields.disabled, 'Completed approvals cannot be reopened');
  assert.ok(Object.values(ui.form.elements).every(field => !field.value));
  assert.equal(ui.focus(), 'title');
  assert.match(ui.title.textContent, /approved/u);
  assert.match(ui.result.textContent, /Finish sign-in.*terminal/u);
  assert.match(ui.result.textContent, /recovery code.*used/iu);
  assert.equal(repository.read(state => state.refreshSessions.length), 1, 'No new browser session');
  assert.ok(repository.read(state => state.deviceAuthorizations[0]?.userId));
});

test('switching the masked factor changes the keyboard and discards only the previous proof', async () => {
  let requests = 0;
  const ui = openPage(devicePage(authorize), async () => {
    requests++;
    return Response.json({approved: true});
  });
  ui.switchProof.onclick();
  assert.equal(ui.proof.inputMode, 'text');
  assert.match(ui.proofLabel.textContent, /Recovery code/u);
  assert.match(ui.proofHint.textContent, /4 groups of 5/u);
  assert.match(ui.switchProof.textContent, /authenticator/u);
  assert.equal(ui.focus(), 'proof');
  assert.equal(ui.proof.value, '');
  assert.equal(ui.password.value, '  test password  ');
  assert.equal(ui.device.value, '1234-abcd');
  assert.equal(ui.email.value, 'owner@example.test');
  ui.proof.value = '012345';
  await ui.submit();
  assert.ok(ui.proof.invalid, 'Six digits can be a partial recovery code');
  assert.match(ui.proofError.textContent, /4 groups of 5/u);
  assert.doesNotMatch(ui.proofError.textContent, /6 digits/u);
  ui.switchProof.onclick();
  assert.equal(ui.proof.inputMode, 'numeric');
  assert.match(ui.proofLabel.textContent, /Authenticator code/u);
  assert.match(ui.proofHint.textContent, /6 digits/u);
  assert.match(ui.switchProof.textContent, /recovery code/u);
  assert.equal(ui.focus(), 'proof');
  assert.ok(!ui.proof.invalid && !ui.proofError.textContent && !ui.proof.value);
  assert.equal(ui.password.value, '  test password  ');
  assert.equal(requests, 0);
  ui.proof.value = '000000';
  await ui.submit();
  assert.equal(requests, 1);
  assert.ok(ui.form.hidden && ui.check.hidden);
  assert.doesNotMatch(ui.result.textContent, /recovery/i);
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
    ui.proof.oninput();
    assert.equal(ui.proof.inputMode, 'text');
    assert.match(ui.proofLabel.textContent, /Recovery code/u);
    assert.equal(ui.proof.value, value);
    assert.equal(ui.focus(), '');
    assert.equal(body, undefined, 'Pasting never approves a device');
    await ui.submit();
    assert.deepEqual(body, {user_code: '1234-ABCD', email: 'owner@example.test',
      password: '  test password  ', totp_code: canonical});
    assert.ok(ui.form.hidden && !ui.password.value && !ui.proof.value);
  }
});

test('a lost recovery approval leaves one committed proof for the original device and never resubmits', async t => {
  const {app, repository, owner, device: {device_code, user_code}} = await approvalFixture(t);
  const remaining = () => repository.read(state => state.users[0]?.recoveryCodeHashes.length);
  assert.equal(remaining(), 8);
  let requests = 0;
  let committed = 0;
  const ui = openPage(devicePage(authorize), async (_url, init) => {
    requests++;
    const response = await app.inject({method: 'POST', url: '/api/v2/auth/device/authorize',
      headers: {'content-type': 'application/json'}, payload: String(init.body)});
    committed = response.statusCode;
    throw new Error('lost approval reply');
  });
  ui.device.value = user_code;
  ui.password.value = 'correct horse battery staple';
  ui.switchProof.onclick();
  ui.proof.value = owner.recoveryCode;
  await ui.submit();
  assert.equal(committed, 200);
  assert.equal(remaining(), 7);
  assert.ok(ui.form.hidden && ui.fields.disabled && !ui.check.hidden);
  assert.equal(ui.focus(), 'title');
  assert.match(ui.result.textContent, /recovery code may already have been used/iu);
  assert.ok(!ui.password.value && !ui.proof.value);
  assert.ok(!ui.result.textContent.includes(owner.recoveryCode));
  await ui.submit();
  assert.equal(requests, 1);
  assert.equal(repository.read(state => state.refreshSessions.length), 1);
  const finish = () => app.inject({method: 'POST', url: '/api/v2/auth/device/token', payload: {device_code}});
  assert.equal((await finish()).statusCode, 200);
  assert.equal((await finish()).statusCode, 400);
  assert.equal(remaining(), 7);
  assert.equal(repository.read(state => state.refreshSessions.length), 2);
});

test('a rate limit without a JSON body still gives wait instructions and never echoes the response', async () => {
  const ui = openPage(devicePage(authorize), async () => new Response('private gateway details', {status: 429}));
  await ui.submit();
  assert.equal(ui.focus(), 'error');
  assert.ok(!ui.form.hidden && !ui.fields.disabled && ui.check.hidden);
  assert.match(ui.error.textContent, /Wait a minute/u);
  assert.doesNotMatch(ui.error.textContent, /private/u);
  assert.ok(!ui.password.value && !ui.proof.value);
});

test('rejected and uncertain requests stay retryable without echoing secrets or claiming success', async () => {
  for (const [status, expected] of [
    [401, /email and password/u], [404, /expired/u], [409, /Another account/u], [429, /Wait a minute/u],
    [503, /could not be confirmed/u], [200, /could not be confirmed/u], [204, /could not be confirmed/u],
    [0, /could not be confirmed/u],
  ] as const) {
    let requests = 0;
    const ui = openPage(devicePage(authorize), async () => {
      requests++;
      if (requests > 1) return Response.json({approved: true});
      if (!status) throw new Error('secret transport detail');
      if (status === 204) return new Response(null, {status});
      return Response.json({approved: status === 200 ? 'true' : true, message: 'secret server detail'}, {status});
    });
    if (!status) {
      ui.switchProof.onclick();
      ui.proof.value = '00ABC-12345-ABCDE-67890';
    }
    await ui.submit();
    assert.equal(requests, 1);
    const uncertain = status === 503 || status === 200 || status === 204 || !status;
    if (uncertain) {
      assert.ok(ui.form.hidden && ui.fields.disabled && !ui.check.hidden);
      assert.equal(ui.focus(), 'title');
      assert.doesNotMatch(ui.title.textContent, /approved/iu);
      assert.match(ui.result.textContent, expected);
      assert.doesNotMatch(ui.result.textContent, /secret|1234-ABCD|owner@|test password|012345|00ABC/u);
      if (status) assert.doesNotMatch(ui.result.textContent, /recovery/u);
      await ui.submit();
      ui.retry.onclick();
      assert.equal(requests, 1, 'Returning to the form never sends the old proof');
      assert.equal(ui.focus(), 'password');
      assert.equal(ui.title.textContent, 'Approve sign-in');
    }
    assert.ok(ui.check.hidden);
    assert.ok(!ui.form.hidden && !ui.fields.disabled);
    assert.equal(ui.device.value, '1234-ABCD');
    assert.equal(ui.email.value, 'owner@example.test');
    assert.ok(!ui.password.value && !ui.proof.value);
    const badCode = status === 404 || status === 409;
    if (!uncertain) assert.equal(ui.focus(), badCode ? 'device' : 'error');
    if (badCode) {
      assert.ok(ui.device.selected);
      ui.device.onblur();
    }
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
      ui.switchProof.onclick();
    }
    ui.proof.value = '123456';
    ui.proof.oninput();
    await ui.submit();
    assert.equal(requests, 2);
    assert.ok(ui.form.hidden && ui.check.hidden && !ui.error.textContent && !ui.codeError.textContent);
  }
});
