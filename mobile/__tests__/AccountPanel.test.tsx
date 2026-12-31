jest.mock('../specs/NativeLumenPlatform', () => ({invoke: jest.fn(), onCaptureEvent: jest.fn()}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View, SafeAreaProvider: require('react-native').View,
}));
import React from 'react';
import {Alert, Dimensions, Text} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {sessionReview, type AccountOverview, type AccountSession, type HouseholdAccess} from '../../shared/account';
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

const household = {id:'house-south', name:'Family', role:'owner', outcome:'transfer',
  properties:[{id:'p',name:'Nursery',paired:false}]} as const;
const email = 'guest@example.test';

async function householdFixture() {
  const f = await fixture([current]);
  await f.press('Back to account');
  const account: AccountOverview = {...overview([current]), households:[
    household, {...household,id:'house-north',role:'manager',outcome:'leave'},
  ]};
  f.read.mockResolvedValue(account);
  await f.press('Refresh account');
  const enterField = (accessibilityLabel:string, text:string) => act(async () => {
    f.view.root.findByProps({accessibilityLabel}).props.onChangeText(text);
  });
  return {...f, account, enterField};
}

test.each(['viewer','manager'] as const)('the %s invitation review binds the role, normalized recipient and every property', async role => {
  const f = await householdFixture();
  try {
    expect(f.text()).not.toMatch(/Invite member to Family · house-north|Manage access to Family · house-north/);
    await f.press('Invite member to Family · house-south');
    expect(f.button('Viewer').props.accessibilityState.selected).toBe(true);
    expect(f.text()).toContain('current and future properties');
    expect(f.text()).toContain('Nursery · p');
    expect(f.text()).toContain('existing role');
    const label = role === 'viewer' ? 'Viewer' : 'Manager';
    if (role === 'manager') {
      await f.press('Manager');
      expect(f.text()).toContain('correct occupancy');
    }
    await f.enterField('Member email','  Guest@Example.TEST  ');
    const expiry = new Date(Date.now() + 50000).toISOString();
    const send = jest.spyOn(f.controller.api,'invite').mockResolvedValue({invitationCode:'one-time',invitationId:'offer',
      householdId:household.id,email,role,expiresAt:expiry});
    await f.press('Create ' + label + ' invitation');
    const prompt = f.dialog.mock.lastCall?.[1] ?? '';
    for (const part of ['Family · house-south',email,label,'current and future properties']) expect(prompt).toContain(part);
    expect(send).not.toHaveBeenCalled();
    await f.choose(1);
    expect(send).toHaveBeenCalledWith(household.id,email,role,expect.anything());
    expect(f.text()).toContain('one-time');
    expect(f.text()).toContain(new Date(expiry).toLocaleString());
    expect(f.text()).not.toContain('next seven days');
    await f.press('Back to account');
    expect(f.text()).not.toContain('one-time');
  } finally { await f.close(); }
});

test('a changed role cancels a pending invitation confirmation and an open code disappears at its deadline', async () => {
  const f = await householdFixture();
  jest.useFakeTimers();
  try {
    await f.press('Invite member to Family · house-south');
    const expiresAt = new Date(Date.now()+1500).toISOString();
    const issue = jest.spyOn(f.controller.api,'invite').mockResolvedValue({
      householdId:household.id, invitationId:'invitation', invitationCode:'private-code', role:'manager', email,expiresAt,
    });
    await f.enterField('Member email',email);
    await f.press('Create Viewer invitation');
    await f.press('Manager');
    await f.choose(1);
    expect(issue).not.toHaveBeenCalled();
    await f.press('Create Manager invitation');
    await f.choose(1);
    await act(async () => { jest.advanceTimersByTime(1499); });
    expect(f.text()).toContain('private-code');
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(f.text()).not.toContain('private-code');
    expect(f.text()).toContain('expired');
    expect(f.button('Create Manager invitation').props.disabled).toBe(false);
    expect(issue).toHaveBeenCalledTimes(1);
    issue.mockResolvedValueOnce({householdId:household.id, invitationId:'another', invitationCode:'replacement',
      role:'manager', email, expiresAt:new Date(Date.now()+60000).toISOString()});
    await f.press('Create Manager invitation');
    await f.choose(1);
    expect(f.text()).toContain('replacement');
    expect(f.text()).not.toContain('expired');
    expect(issue).toHaveBeenCalledTimes(2);
  } finally { await f.close(); jest.useRealTimers(); }
});

function roster(): HouseholdAccess {
  const expiresAt = new Date(Date.now()+60000).toISOString();
  return {householdId:household.id,name:household.name,review:'review-one',
    members:[{userId:'private-account',email:'user@example.test',role:'owner'},
      {userId:'member',email,role:'manager'}],
    invitations:[{invitationId:'first',email,role:'viewer',expiresAt},
      {invitationId:'other',email:'elsewhere@example.test',role:'manager',expiresAt},
      {invitationId:'second',email,role:'owner',expiresAt}]};
}

test.each(['issue','roster'] as const)('a confirmed loss of Owner access during %s clears obsolete controls', async path => {
  const f = await householdFixture();
  const rejected = ApiError.response(403,'{"error":{"code":"forbidden"}}');
  jest.spyOn(f.controller.api,'householdAccess').mockRejectedValue(rejected);
  jest.spyOn(f.controller.api,'invite').mockRejectedValue(rejected);
  try {
    if (path === 'issue') {
      await f.press('Invite member to Family · house-south');
      await f.enterField('Member email',email);
      await f.press('Create Viewer invitation');
      await f.choose(1);
    } else await f.press('Manage access to Family · house-south');
    expect(f.text()).toContain('Load account details');
    expect(f.text()).not.toMatch(/Create Viewer invitation|Refresh access|Invite Owner to Family/);
    expect(f.controller.getSnapshot().session).toBe('ready');
  } finally { await f.close(); }
});

test('a repeat invitation keeps its actual role visible and preserves receipt cleanup advice', async () => {
  const f = await householdFixture();
  const refresh = jest.spyOn(f.controller,'refresh');
  jest.spyOn(f.controller.api,'acceptInvitation').mockImplementation(async (_code, action) => {
    if (!action) throw new Error('Missing account scope');
    action.delivered = async () => { throw new Error('Unlock storage to finish confirmation.'); };
    return {householdId:'house-north', role:'manager'};
  });
  try {
    await f.press('Accept invitation');
    await f.enterField('One-time invitation','temporary');
    await f.press('Join household');
    await f.choose(1);
    expect(f.text()).toContain('Invitation accepted');
    expect(f.text()).toContain('Manager in Family · house-north');
    expect(f.text()).toContain('Your role stayed the same');
    expect(f.text()).toContain('Unlock storage to finish confirmation');
    expect(refresh).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('roster removal reviews every matching offer and local phone access, then separates the receipt from a failed refresh', async () => {
  const f = await householdFixture();
  const directory = roster();
  try {
    const load = jest.spyOn(f.controller.api,'householdAccess').mockResolvedValueOnce(directory)
      .mockRejectedValueOnce(new Error('private transport details'));
    const remove = jest.spyOn(f.controller.api,'removeMember').mockResolvedValue();
    await f.press('Manage access to Family · house-south');
    expect(load).toHaveBeenCalledWith(household.id,expect.anything());
    expect(f.text()).toContain('guest@example.test');
    expect(f.text()).not.toContain('review-one');
    expect(f.view.root.findAllByProps({accessibilityLabel:'Remove user@example.test'})).toHaveLength(0);
    await f.press('Remove guest@example.test');
    const prompt = f.dialog.mock.lastCall?.[1] ?? '';
    for (const item of ['Family · house-south','Manager','guest@example.test','first','second','Viewer','Owner','Paired phones'])
      expect(prompt).toContain(item);
    expect(prompt).not.toContain('elsewhere@example.test');
    await f.choose(0);
    expect(remove).not.toHaveBeenCalled();
    await f.press('Remove guest@example.test');
    await f.choose(1);
    expect(remove).toHaveBeenCalledWith(household.id,'member',directory.review,expect.anything());
    expect(f.text()).toContain('Membership removed');
    expect(f.text()).not.toContain('private transport details');
    expect(f.view.root.findAllByProps({accessibilityLabel:'Remove guest@example.test'})).toHaveLength(0);
    expect(f.button('Refresh access').props.disabled).toBe(false);
  } finally { await f.close(); }
});

test('withdrawal is scoped to one pending offer and an older review cannot run after refresh or navigation', async () => {
  const f = await householdFixture();
  const initial = roster();
  try {
    const load = jest.spyOn(f.controller.api,'householdAccess').mockResolvedValueOnce(initial)
      .mockResolvedValue({...initial,review:'review-two'});
    const withdraw = jest.spyOn(f.controller.api,'withdrawInvitation').mockResolvedValue();
    const title = 'Withdraw invitation for guest@example.test · Viewer · first';
    await f.press('Manage access to Family · house-south');
    await f.press(title);
    expect(f.dialog.mock.lastCall?.[1]).toContain('first');
    await f.press('Refresh access');
    await f.choose(1);
    expect(withdraw).not.toHaveBeenCalled();
    await f.press(title);
    await f.press('Back to account');
    await f.choose(1);
    expect(withdraw).not.toHaveBeenCalled();
    await f.press('Manage access to Family · house-south');
    await f.press(title);
    load.mockResolvedValueOnce({...initial, review:'review-three',invitations:initial.invitations.slice(1)});
    await f.choose(1);
    expect(withdraw).toHaveBeenCalledWith(household.id,'first','review-two',expect.anything());
    expect(f.text()).toContain('Invitation withdrawn');
    expect(f.view.root.findAllByProps({accessibilityLabel:title})).toHaveLength(0);
    expect(f.button('Withdraw invitation for guest@example.test · Owner · second').props.disabled).toBe(false);
  } finally { await f.close(); }
});

test('the roster requires another review after an offer expires or a concurrent change is reported', async () => {
  const f = await householdFixture();
  jest.useFakeTimers();
  try {
    const initial = roster();
    const load = jest.spyOn(f.controller.api,'householdAccess').mockResolvedValue(initial);
    const remove = jest.spyOn(f.controller.api,'removeMember').mockRejectedValue(
      ApiError.response(409, '{"error":{"code":"household_changed"}}'));
    await f.press('Manage access to Family · house-south');
    await f.press('Remove guest@example.test');
    await act(async () => { jest.advanceTimersByTime(60000); });
    await f.choose(1);
    expect(remove).not.toHaveBeenCalled();
    expect(f.text()).toContain('expired');
    load.mockResolvedValueOnce({...initial,review:'next',invitations:[]});
    await f.press('Refresh access');
    await f.press('Remove guest@example.test');
    await f.choose(1);
    expect(remove).toHaveBeenCalledWith(household.id,'member','next',expect.anything());
    expect(f.text()).toContain('Refresh access');
    expect(f.view.root.findAllByProps({accessibilityLabel:'Remove guest@example.test'})).toHaveLength(0);
  } finally { await f.close(); jest.useRealTimers(); }
});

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
