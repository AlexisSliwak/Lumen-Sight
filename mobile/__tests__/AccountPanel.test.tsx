jest.mock('../specs/NativeLumenPlatform', () => ({invoke: jest.fn(), onCaptureEvent: jest.fn()}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View, SafeAreaProvider: require('react-native').View,
}));
import React from 'react';
import {Alert, Dimensions, Text} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {sessionReview, type AccountOverview, type AccountSession} from '../../shared/account';
import {Application} from '../src/App';
import {Controller} from '../src/controller';
import {ApiError} from '../src/api';
import {deferred} from './helpers';

const start = '2026-12-01T12:00:00.000Z', end = '2027-01-01T12:00:00.000Z';
const current: AccountSession = {id:'private-current', current:true, client:'mobile', createdAt:start, expiresAt:end};
const first: AccountSession = {...current, current:false, client:'desktop', id:'private-alpha'};
const second = {...first, id:'private-bravo'};
function overview(sessions: readonly AccountSession[]): AccountOverview {
  return {id:'private-account', email:'user@example.test', review:'private-review', createdAt:start, sessions,
    households:[{id:'private-house',name:'Home',role:'viewer',outcome:'leave',properties:[]}]};
}

test('session review ranks instants with private tie breakers before filtering and never renumbers for input order', () => {
  const later = {...first,id:'private-later',createdAt:'2026-12-01T11:00:00-02:00'};
  const expiring = {...first,id:'private-expiring',expiresAt:'2026-12-30T00:00:00Z'};
  const mobile = {...current,id:'private-remote',current:false,createdAt:'2026-12-15T00:00:00Z'};
  const sessions = Object.freeze([second,current,expiring,first,mobile,later]);
  const review = sessionReview(sessions);
  expect(review.current).toBe(current);
  expect(review.others.map(({session,clientNumber,clientCount}) => [session.id,clientNumber,clientCount]))
    .toEqual([[mobile.id,1,1],[later.id,1,4],[first.id,2,4],[second.id,3,4],[expiring.id,4,4]]);
  expect(sessionReview([...sessions].reverse())).toEqual(review);
  expect(sessionReview([current])).toEqual({current,others:[]});
  expect(sessionReview([])).toEqual({current:undefined,others:[]});
});

async function fixture(sessions: AccountSession[]) {
  const controller = new Controller({async invoke() { return null; },subscribe() { return () => undefined; }},
    'https://coordinator.example.test');
  jest.spyOn(controller.api,'login').mockResolvedValue(null);
  jest.spyOn(controller.api,'homes').mockResolvedValue([]);
  const read = jest.spyOn(controller.api,'account').mockResolvedValue(overview(sessions));
  const revoke = jest.spyOn(controller.api,'revokeSession').mockResolvedValue();
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={controller}/>); });
  if (!renderer) throw new Error('Missing application');
  const view = renderer;
  const button = (accessibilityLabel:string) => view.root.findByProps({accessibilityRole:'button',accessibilityLabel});
  const press = async (label:string) => {
    const control = button(label);
    expect(control.props.disabled).not.toBe(true);
    await act(async () => { control.props.onPress(); });
  };
  const choose = (answer:0|1) => act(async () => { dialog.mock.lastCall?.[2]?.[answer]?.onPress?.(); });
  const text = () => view.root.findAllByType(Text).flatMap(node => node.props.children).join(' ');
  const search = () => view.root.findByProps({accessibilityLabel:'Search other sessions'});
  const enter = (value:string) => act(async () => { search().props.onChangeText(value); });
  const close = () => act(async () => { view.unmount(); });
  await act(async () => { await controller.login('user','password'); });
  await press('Settings');
  await press('Load account details');
  await press('Active sessions (' + sessions.length + ')');
  return {controller,view,button,press,choose,text,search,enter,close,read,revoke,dialog};
}

afterEach(() => { jest.restoreAllMocks(); });

test('same-time sign-ins have distinct visible and spoken choices, including the exact confirmation on compact screens', async () => {
  jest.spyOn(Dimensions,'get').mockReturnValue({width:320,height:640,fontScale:1.5,scale:1});
  const f = await fixture([second,first,current]);
  const signedIn = new Date(start).toLocaleString();
  const action = 'Sign out desktop session · ' + signedIn;
  try {
    expect(f.text().indexOf('This phone')).toBeLessThan(f.text().indexOf('Other sessions'));
    expect(f.text()).toContain('3 total');
    expect(f.text()).toContain('2 other sessions');
    expect(f.text()).toContain('Paired phones');
    expect(f.text()).not.toContain('Sign out mobile session');
    expect(JSON.stringify(f.view.toJSON())).not.toContain('private-');
    await f.press(action + ' · Entry 1');
    await f.choose(0);
    expect(f.revoke).not.toHaveBeenCalled();
    await f.press(action + ' · Entry 2');
    const message = f.dialog.mock.lastCall?.[1];
    expect(message).toContain('desktop');
    expect(message).toContain('Entry 2');
    expect(message).toContain(signedIn);
    expect(message).toContain(new Date(end).toLocaleString());
    expect(message).toContain('Local controller pairings stay active');
    expect(message).not.toContain('private-');
    f.read.mockResolvedValueOnce(overview([current,first]));
    await f.choose(1);
    expect(f.revoke).toHaveBeenCalledTimes(1);
    expect(f.revoke).toHaveBeenCalledWith(second.id);
    expect(f.text()).toContain('Coordinator session ended');
    expect(f.text()).toContain('1 other session');
    expect(f.text()).not.toContain('Entry 2');
    expect(f.button('Sign out desktop session').props.disabled).toBe(false);
  } finally { await f.close(); }
});

test('find older sessions by client and local date, refresh in place, then recover from no matches', async () => {
  const desktops = Array.from({length:12},(_,i) => ({...first,id:'private-'+i,
    createdAt:new Date(Date.UTC(2026,11,i+1,12)).toISOString()}));
  const browser:AccountSession = {...first,id:'private-browser',client:'browser'};
  const f = await fixture([browser,...desktops,current]);
  const latest = new Date(Date.UTC(2026,11,12,12)).toLocaleString();
  const early = new Date(start).toLocaleString();
  try {
    expect(f.text()).toContain('13 other sessions');
    expect(f.text()).toContain('Sign out desktop session · ' + latest);
    expect(f.text()).not.toContain('Sign out browser session');
    await f.press('Show more sessions');
    expect(f.text().indexOf('Sign out desktop session · ' + latest))
      .toBeLessThan(f.text().indexOf('Sign out desktop session · ' + early));
    expect(f.text()).toContain('Sign out browser session');
    await f.enter('private-browser');
    expect(f.text()).toContain('No matching sessions.');
    expect(f.text()).toContain('This phone');
    await f.enter('BROWSER ' + early);
    expect(f.text()).toContain('Sign out browser session');
    expect(f.text()).not.toContain('Sign out desktop session');
    const pending = deferred<AccountOverview>();
    f.read.mockReturnValueOnce(pending.promise);
    await f.press('Refresh account');
    expect(f.button('Sign out browser session').props.disabled).toBe(true);
    expect(f.search().props.value).toBe('BROWSER ' + early);
    await act(async () => { pending.resolve(overview([current,first])); });
    expect(f.search().props.value).toBe('BROWSER ' + early);
    expect(f.text()).toContain('No matching sessions.');
    expect(f.text()).toContain('1 other session');
    await f.press('Clear search');
    expect(f.text()).toContain('Sign out desktop session');
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.revoke).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('confirmation expires on a refreshed list or leaving the review even for the same account', async () => {
  const f = await fixture([current,first]);
  try {
    const stalePress = f.button('Sign out desktop session').props.onPress;
    await f.press('Sign out desktop session');
    f.read.mockResolvedValueOnce(overview([current,second]));
    await f.press('Refresh account');
    await f.choose(1);
    expect(f.revoke).not.toHaveBeenCalled();
    await act(async () => { stalePress(); });
    expect(f.dialog).toHaveBeenCalledTimes(1);
    await f.press('Sign out desktop session');
    await f.press('Back to account');
    await f.choose(1);
    expect(f.revoke).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test.each([404,503])('a second sign-out failure (%i) clears the earlier receipt only after confirmation', async status => {
  const browser:AccountSession = {...first,id:'private-browser',client:'browser'};
  const f = await fixture([current,first,browser]);
  try {
    f.read.mockResolvedValueOnce(overview([current,first]));
    await f.press('Sign out browser session');
    await f.choose(1);
    expect(f.text()).toContain('Coordinator session ended');
    await f.press('Sign out desktop session');
    await f.choose(0);
    expect(f.text()).toContain('Coordinator session ended');
    f.revoke.mockRejectedValueOnce(ApiError.response(status,status === 404 ? '{"error":{"code":"session_missing"}}' : '{}'));
    await f.press('Sign out desktop session');
    await f.choose(1);
    expect(f.text()).toContain(status === 404 ? 'Refresh your active sessions.' : 'temporarily unavailable');
    expect(f.text()).not.toContain('Coordinator session ended');
    expect(f.revoke.mock.calls).toEqual([[browser.id],[first.id]]);
    expect(f.read).toHaveBeenCalledTimes(2);
  } finally { await f.close(); }
});

test('a delayed earlier approval cannot erase a confirmed sign-out after its follow-up read failed', async () => {
  const browser:AccountSession = {...first,id:'private-browser',client:'browser'};
  const f = await fixture([current,first,browser]);
  try {
    await f.press('Sign out browser session');
    const stale = f.dialog.mock.lastCall?.[2]?.[1]?.onPress;
    if (!stale) throw new Error('Missing sign-out confirmation');
    await f.press('Sign out desktop session');
    f.read.mockRejectedValueOnce(new Error('private-network-detail'));
    await f.choose(1);
    expect(f.text()).toContain('Coordinator session ended');
    await act(async () => { stale(); });
    expect(f.text()).toContain('Coordinator session ended. Local pairings stay active. Reload account details');
    expect(f.text()).not.toContain('private-network-detail');
    expect(f.revoke.mock.calls).toEqual([[first.id]]);
    expect(f.read).toHaveBeenCalledTimes(2);
  } finally { await f.close(); }
});

test('a missing session cannot look like a confirmed sign-out or trigger another write on refresh', async () => {
  const f = await fixture([current,first]);
  try {
    f.revoke.mockRejectedValueOnce(ApiError.response(404,'{"error":{"code":"session_missing","message":"private-data"}}'));
    await f.press('Sign out desktop session');
    await f.choose(1);
    expect(f.text()).toContain('Refresh your active sessions.');
    expect(f.text()).not.toMatch(/Coordinator session ended|private-data/);
    f.read.mockResolvedValueOnce(overview([current]));
    await f.press('Refresh account');
    expect(f.text()).toContain('No other active sessions.');
    expect(f.revoke).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
});

test('idle review does not poll and signing out fences a pending session refresh', async () => {
  jest.useFakeTimers();
  const f = await fixture([current,first]);
  try {
    await act(async () => { jest.advanceTimersByTime(600_000); });
    expect(f.read).toHaveBeenCalledTimes(1);
    const pending = deferred<AccountOverview>();
    f.read.mockReturnValueOnce(pending.promise);
    await f.press('Refresh account');
    jest.spyOn(f.controller.api,'logout').mockResolvedValue(true);
    await act(async () => { await f.controller.logout(); });
    await act(async () => { pending.resolve(overview([current,first,second])); });
    expect(f.controller.getSnapshot().session).toBe('signedOut');
    expect(f.text()).not.toMatch(/This phone|user@example.test|Sign out desktop session|Active sessions/);
    expect(f.revoke).not.toHaveBeenCalled();
  } finally { await f.close(); jest.useRealTimers(); }
});

test('a failed session refresh removes stale actions, allows retry and respects rejected access', async () => {
  const f = await fixture([current,first]);
  try {
    f.read.mockRejectedValueOnce(new Error('private-network-detail'));
    await f.press('Refresh account');
    expect(f.text()).toContain('Could not refresh active sessions.');
    expect(f.text()).not.toMatch(/private-|Sign out desktop session/);
    f.read.mockResolvedValueOnce(overview([current]));
    await f.press('Load account details');
    await f.press('Active sessions (1)');
    expect(f.text()).toContain('No other active sessions.');
    expect(f.text()).not.toContain('Sign out mobile session');
    f.read.mockRejectedValueOnce(ApiError.response(401,'{"error":{"code":"session_revoked"}}'));
    await f.press('Refresh account');
    expect(f.controller.getSnapshot().session).toBe('signedOut');
    expect(f.text()).not.toMatch(/This phone|user@example.test|Load account details/);
    expect(f.revoke).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
