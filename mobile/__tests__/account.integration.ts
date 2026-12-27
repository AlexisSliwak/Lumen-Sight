jest.mock('../specs/NativeLumenPlatform', () => ({__esModule: true, default: {}}));
jest.mock('../src/live', () => ({watch: jest.fn(() => jest.fn())}));
import {fork} from 'node:child_process';
import {on, once} from 'node:events';
import {join} from 'node:path';
import {Api, type Requester} from '../src/api';
import {Controller} from '../src/controller';
import {integer, list, object, string} from '../src/validation';
import {memoryCredentials, nativeFixture} from './helpers';

const email = 'owner@example.test', password = 'correct horse battery staple';
async function withPhone(check: (
  phone: Controller, recovery: string, report: (worldRevision: number, count: number, edgeId?: string) => Promise<void>,
) => Promise<void>) {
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
    let issued = 0;
    const api = new Api(origin, credentials, async () => 'phone-integration-' + ++issued, send, native);
    phone.api = api;
    await phone.initialize();
    await phone.login(email, password);
    expect(phone.getSnapshot().session).toBe('totp');
    await phone.totp(string(fixture.code));
    expect(phone.getSnapshot()).toMatchObject({session: 'ready', error: null});

    await check(phone, string(fixture.recovery), async (worldRevision, count, edgeId = 'test-edge') => {
      server.send({kind: 'observation', worldRevision, count, edgeId});
      expect(await receive()).toEqual({observed: true});
    });
  } finally {
    if (server.connected) server.disconnect();
    await phone.dispose();
    expect((await exited)[0]).toBe(0);
  }
}

test('phone login, activation checks, session revocation, export and deletion against the control plane', () =>
  withPhone(async (phone, recovery) => {
    const {api} = phone;
    const [home] = phone.getSnapshot().homes;
    if (!home) throw new Error('Missing test property');
    const before = await api.runtime(home.id);
    const review = await api.readiness(home.id);
    expect(review).toMatchObject({homeId: home.id, worldRevision: before.worldRevision, configRevision: before.configRevision});
    expect(review.issues.map(issue => issue.step)).toEqual(expect.arrayContaining([
      expect.stringContaining('Shadow'), expect.stringContaining('paired controller'),
    ]));
    expect(await api.runtime(home.id)).toEqual(before);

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
    for (const secret of [current.review, string(current.sessions[0]?.id), recovery])
      expect(exported.includes(secret)).toBe(false);

    await expect(api.deleteAccount(current.review, email, 'wrong', recovery))
      .rejects.toMatchObject({status: 403, message: expect.stringContaining('authenticator')});
    expect(await api.restore()).toBe(true);
    await phone.deleteAccount(current.review, email, password, recovery);
    expect(phone.getSnapshot()).toMatchObject({session: 'signedOut', error: null});
    expect(await api.restore()).toBe(false);
    expect(await api.credentials.read('saved')).toBe('intact');
  }), 120000);

test('the coordinator rejects counts, worlds and controllers that changed before the phone request arrived', () =>
  withPhone(async (phone, _recovery, report) => {
    const [home] = phone.getSnapshot().homes;
    if (!home) throw new Error('Missing test property');
    await report(1, 3);
    await phone.select(home);
    const accepted = jest.fn();
    const correct = () => phone.command('occupancy', 'hall', {count: 5}, accepted);
    const activate = () => phone.command('lifecycle', '', {lifecycle: 'active'}, accepted);
    const rejected = async (command: () => Promise<void>, world: number, count: number, edgeId = 'test-edge') => {
      await report(world, count, edgeId);
      await command();
      expect(accepted).not.toHaveBeenCalled();
      expect(phone.getSnapshot()).toMatchObject({
        runtime: {worldRevision: world, edge:{id:edgeId}, sections: [{count}]}, commandStatus: null, needsRefresh: false,
      });
      expect(phone.getSnapshot().error).toMatch(/confirm again/i);
      expect(await phone.api.credentials.read('lumen_pending_requests_v1')).toBeNull();
    };
    await rejected(correct, 1, 0);
    await rejected(correct, 2, 0);
    await rejected(activate, 3, 0);
    await rejected(correct, 3, 0, 'replacement');
    await correct();
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(phone.getSnapshot().commandStatus).toContain('Queued correction for Hall to 5');
    expect(phone.getSnapshot().runtime?.sections[0]?.count).toBe(0);
  }), 120000);
