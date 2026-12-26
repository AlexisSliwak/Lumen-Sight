jest.mock('../specs/NativeLumenPlatform', () => ({__esModule: true, default: {}}));
import {fork} from 'node:child_process';
import {on, once} from 'node:events';
import {join} from 'node:path';
import {Api, type Requester} from '../src/api';
import {Controller} from '../src/controller';
import {integer, list, object, string} from '../src/validation';
import {memoryCredentials, nativeFixture} from './helpers';

test('phone login, session revocation, export and deletion against the control plane', async () => {
  const origin = 'https://phone.test';
  const credentials = memoryCredentials({saved: 'intact'});
  const {native} = nativeFixture();
  const phone = new Controller(native, origin);
  const server = fork(join(__dirname, 'account-server.mjs'), [], {timeout: 90000});
  const exited = once(server, 'exit');
  const messages = on(server, 'message', {close: ['exit']});
  async function receive() {
    const next = await messages.next();
    if (next.done) throw new Error('Account fixture stopped. Build the root services before running this test.');
    return object(next.value[0]);
  }
  try {
    const fixture = await receive();
    const send: Requester = async (url, {method, headers, body}) => {
      const target = new URL(url);
      expect(target.origin).toBe(origin);
      if (body && typeof body !== 'string') throw new Error('Unexpected binary account request.');
      server.send({method, headers, payload: body, url: target.pathname + target.search});
      const reply = await receive();
      const status = integer(reply.status);
      return {ok: status >= 200 && status < 300, status, text: async () => string(reply.body)};
    };
    const api = new Api(origin, credentials, async () => 'phone-integration', send, native);
    phone.api = api;
    await phone.initialize();
    const email = 'owner@example.test', password = 'correct horse battery staple';
    await phone.login(email, password);
    expect(phone.getSnapshot().session).toBe('totp');
    await phone.totp(string(fixture.code));
    expect(phone.getSnapshot()).toMatchObject({session: 'ready', error: null});

    const account = await api.account();
    expect(account.sessions.filter(session => session.current).map(session => session.client)).toEqual(['mobile']);
    expect(account.households.map(item => item.name)).toEqual(['Test Household']);
    const other = account.sessions.find(session => !session.current);
    if (!other) throw new Error('Expected an existing session to revoke.');
    await api.revokeSession(other.id);
    const current = await api.account();
    expect(current.sessions).toHaveLength(1);
    const exported = await api.exportAccount(current);
    expect(list(object(JSON.parse(exported)).activity).length).toBeGreaterThan(0);
    for (const secret of [current.review, string(current.sessions[0]?.id), string(fixture.recovery)])
      expect(exported.includes(secret)).toBe(false);

    const recovery = string(fixture.recovery);
    await expect(api.deleteAccount(current.review, email, 'wrong', recovery))
      .rejects.toMatchObject({status: 403, message: expect.stringContaining('authenticator')});
    expect(await api.restore()).toBe(true);
    await phone.deleteAccount(current.review, email, password, recovery);
    expect(phone.getSnapshot()).toMatchObject({session: 'signedOut', error: null});
    expect(await api.restore()).toBe(false);
    expect(await credentials.read('saved')).toBe('intact');
  } finally {
    if (server.connected) server.disconnect();
    await phone.dispose();
    expect((await exited)[0]).toBe(0);
  }
}, 120000);
