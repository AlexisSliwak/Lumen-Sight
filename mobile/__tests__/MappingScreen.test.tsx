jest.mock('../src/live', () => ({watch: jest.fn(() => jest.fn())}));
jest.mock('../specs/NativeLumenPlatform', () => ({invoke: jest.fn(), onCaptureEvent: jest.fn()}));
import React, {useSyncExternalStore} from 'react';
import {Alert, Text} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {Controller} from '../src/controller';
import {MappingScreen} from '../src/MappingScreen';
import {SavedPasses} from '../src/SavedPasses';
import type {Home} from '../src/models';
import {decode, encode, platform, utf8} from '../src/platform';
import type {PassSummary, Spool} from '../src/spool';
import {deferred, flush, nativeFixture} from './helpers';

const home: Home = {id:'studio', name:'Studio', role:'manager', lifecycle:'shadow', edgeOnline:true};
const other = 'https://other.test/site';
const position = 'Camera X Y Z in metres';
const paste = 'Survey positions A, B and C';

async function acknowledge(spool: Spool, pass: Pick<PassSummary, 'capture_id' | 'home_id' | 'coordinator'>) {
  const frame = spool.nextFrame(pass.capture_id);
  if (!frame) throw new Error('Missing frame');
  await spool.acknowledge(pass, frame, {
    accepted:true, home_id:pass.home_id, capture_id:pass.capture_id, frame_id:frame.frame_id,
    sequence:frame.sequence, chunk_hashes:frame.chunks.map(chunk => chunk.plain_sha256),
  });
}

async function recording(spool: Spool, state: 'interrupted' | 'finished', sent = false, coordinator?: string) {
  const pass = await spool.start(home.id, coordinator);
  await spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(1,2), {});
  if (sent) await acknowledge(spool,pass);
  await spool.finish(pass.capture_id, state);
  return pass.capture_id;
}

async function fixture(local = false) {
  const device = nativeFixture();
  const controller = new Controller({
    invoke: (op,args) => op.startsWith('credentials.') ? Promise.resolve(null) : device.native.invoke(op,args),
    subscribe: device.native.subscribe,
  }, 'https://coordinator.test');
  const {mapping} = controller;
  const request = jest.spyOn(platform,'invoke').mockRejectedValue(new Error('Offline'));
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  jest.spyOn(mapping,'checkCapabilities').mockResolvedValue();
  jest.spyOn(mapping,'access').mockResolvedValue({origin:'https://edge.test',token:'test'});
  if (local) await mapping.loadSavedPasses();
  else {
    jest.spyOn(controller.api,'runtime').mockResolvedValue({
      homeId:home.id, worldRevision:2, configRevision:3, eventSequence:5, lifecycle:'shadow',
      lights:[], cameras:[], sections:[], edge:{online:false, state:'offline', observedAt:null},
    });
    await controller.select(home);
    await flush();
  }
  function Screen() {
    const state = useSyncExternalStore(controller.subscribe,controller.getSnapshot);
    if (local) return <SavedPasses controller={controller} busy={state.busy} close={jest.fn()}/>;
    return state.home && <MappingScreen controller={controller} home={state.home} runtime={state.runtime}
      disabled={state.busy}/>;
  }
  let view: ReactTestRenderer;
  const open = async () => act(async () => { view = create(<Screen/>); });
  const close = async () => act(async () => { view?.unmount(); await controller.dispose(); });
  const text = () => view.root.findAllByType(Text).flatMap(node => node.props.children).join(' ');
  const button = (accessibilityLabel:string) => view.root.findByProps({accessibilityRole:'button',accessibilityLabel});
  const press = async (label:string) => {
    const control = button(label);
    expect(control.props.disabled).not.toBe(true);
    await act(async () => { control.props.onPress(); });
  };
  const input = (accessibilityLabel:string) => view.root.findByProps({accessibilityLabel});
  const enter = async (label:string, value:string) => act(async () => { input(label).props.onChangeText(value); });
  const frame = async (sequence:number, tracked = true, timestamp = sequence+1, source?:string) => act(async () => {
    device.emit({type:'frame', capture_id:mapping.active, sequence, frame_id:'f'+sequence,
      timestamp_ns:timestamp, rgb_bytes:'AQID', metadata:{source,
        pose_confidence:tracked ? 1 : 0, pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,sequence,0,0,1],
      }});
    await flush();
  });
  return {controller, mapping, device, open, close, text, button, press, enter, input, frame, request, dialog};
}

afterEach(() => { jest.restoreAllMocks(); });

test.each([
  {frames:0, span:0, tracked:0, warn:true},
  {frames:1, span:0, tracked:1, warn:true},
  {frames:29, span:6, tracked:29, warn:true},
  {frames:30, span:2.99, tracked:30, warn:true},
  {frames:30, span:6, tracked:29, warn:true},
  {frames:30, span:3, tracked:30, warn:false},
])('finish guidance for $frames saved frames over $span seconds with $tracked tracked', async ({frames,span,tracked,warn}) => {
  const f = await fixture();
  try {
    f.mapping.status = {worldRevision:0,registrationRequired:false,activeLease:true,fallback:true};
    await f.open();
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    for (let i = 0; i < frames; i++) await f.frame(i,i < tracked,1 + Math.round(i * span * 1e9 / Math.max(1,frames-1)));
    const id = f.mapping.active;
    expect(f.text()).toContain('30 qualified frames spanning at least 3 seconds');
    expect(f.text()).toContain(tracked + ' tracked');
    await f.press('Finish this pass');
    if (warn) {
      expect(f.dialog.mock.lastCall?.[1]).toMatch(/30 qualified frames/);
      await act(async () => { f.dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
      expect(f.mapping.active).toBe(id);
      await f.press('Finish this pass');
      await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    } else expect(f.dialog).not.toHaveBeenCalled();
    expect(f.mapping.active).toBeNull();
    if (frames) expect(f.mapping.savedPasses).toMatchObject([{capture_id:id,state:'finished',pending_frames:frames}]);
    else expect(f.text()).toContain('No frames were captured');
    expect(f.request).not.toHaveBeenCalled();
    await f.press('Start mapping pass');
    expect(f.text()).toContain('0 tracked');
  } finally { await f.close(); }
});

test.each(['android_camerax','ios_avfoundation'])('RGB-only provider %s explains the limitation and still permits saving', async source => {
  const f = await fixture();
  try {
    const capabilities = {camera_available:true,pose_tracking_available:false,depth_mode:'unavailable'};
    f.mapping.capabilities = capabilities;
    f.mapping.status = {worldRevision:1,registrationRequired:true,activeLease:true,fallback:true};
    await f.open();
    expect(f.text()).toContain('RGB alone cannot build a map');
    expect(f.text()).toContain('phone with pose tracking');
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    await f.frame(0,false,1,source);
    expect(f.text()).toContain('RGB alone cannot build a map');
    expect(f.text()).not.toMatch(/Hold still|Wait for steady tracking/);
    expect(f.button('Mark position A').props.disabled).toBe(true);
    await f.press('Finish this pass');
    expect(f.dialog.mock.lastCall?.[1]).toContain('RGB alone cannot build a map');
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(f.mapping.savedPasses).toMatchObject([{state:'finished',pending_frames:1}]);
  } finally { await f.close(); }
});

test('pending AR setup, temporary tracking loss and an actual fallback give different guidance', async () => {
  const f = await fixture();
  try {
    f.mapping.capabilities = {camera_available:true,pose_tracking_available:false,depth_mode:'checking'};
    await f.open();
    expect(f.text()).toContain('AR setup');
    expect(f.text()).not.toContain('RGB alone cannot build a map');
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    f.mapping.capabilities = {camera_available:true,pose_tracking_available:true,depth_mode:'metric'};
    await f.frame(0,false,1,'ios_arkit');
    expect(f.text()).toContain('Hold still');
    await f.frame(1,true,1e9,'ios_arkit');
    expect(f.text()).not.toContain('Hold still');
    await f.frame(2,false,2e9,'android_camerax');
    expect(f.text()).toContain('RGB alone cannot build a map');
    expect(f.text()).not.toMatch(/Hold still|Wait for steady tracking/);
    await f.frame(3,true,3e9,'android_arcore');
    expect(f.text()).not.toContain('RGB alone cannot build a map');
  } finally { await f.close(); }
});

test.each([true,false])('pose-only guidance respects controller depth estimation %s', async fallback => {
  const f = await fixture();
  try {
    f.mapping.capabilities = {camera_available:true,pose_tracking_available:true,depth_mode:'pose_only'};
    f.mapping.status = {worldRevision:0,registrationRequired:false,activeLease:true,fallback};
    await f.open();
    expect(f.text().includes('configure the optional depth model')).toBe(!fallback);
    expect(f.text()).not.toContain('RGB alone cannot build a map');
  } finally { await f.close(); }
});

test.each([true,false])('recent results identify both passes when the successful result arrives first %s', async committedFirst => {
  const f = await fixture();
  try {
    const first = await recording(f.mapping.spool,'finished',true);
    const second = await recording(f.mapping.spool,'finished',true);
    const committed = committedFirst ? first : second;
    const stale = committedFirst ? second : first;
    for (const id of [first,second]) f.request.mockResolvedValueOnce({status:200,body:encode(utf8(JSON.stringify({
      home_id:home.id,capture_id:id,final_sequence:1,state:'complete',
      reconstruction:id === committed ? {decision:'commit',reasons:[],world_revision:3,cloud_sync:'queued'} :
        {decision:'pending',reasons:['survey_world_changed'],world_revision:3,cloud_sync:'not_required'},
    })))});
    await f.open();
    await f.press('Retry upload');
    expect(f.mapping.savedPasses).toHaveLength(0);
    expect(f.text()).toContain('World updated to revision 3. Cloud synchronization queued.');
    expect(f.text()).toContain('Refresh the current model and survey again.');
    expect(f.text()).toContain(committed);
    expect(f.text()).toContain(stale);
    await f.press('Retry upload');
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.text().match(/World updated to revision 3/g)).toHaveLength(1);
    await f.press('Dismiss result for pass '+stale);
    expect(f.text()).not.toContain(stale);
    expect(f.text()).not.toContain('Refresh the current model');
    expect(f.text()).toContain(committed);
    await act(async () => { await f.controller.select({...home,role:'viewer'}); });
    expect(f.text()).not.toContain(committed);
    expect(f.text()).not.toContain('World updated');
  } finally { await f.close(); }
});

test('a later upload failure leaves the successful result visible alongside the retry', async () => {
  const f = await fixture();
  try {
    const committed = await recording(f.mapping.spool,'finished',true);
    const unknown = await recording(f.mapping.spool,'finished',true);
    f.request.mockResolvedValueOnce({status:200,body:encode(utf8(JSON.stringify({
      home_id:home.id,capture_id:committed,final_sequence:1,state:'complete',
      reconstruction:{decision:'commit',reasons:[],world_revision:5,cloud_sync:'complete'},
    })))});
    await f.open();
    await f.press('Retry upload');
    expect(f.text()).toContain('World updated to revision 5. Cloud synchronization complete.');
    expect(f.text()).toContain('Upload paused');
    expect(f.text()).toContain(committed);
    expect(f.mapping.savedPasses).toMatchObject([{capture_id:unknown}]);
    expect(f.button('Check final result for pass '+unknown).props.disabled).toBe(false);
  } finally { await f.close(); }
});

test('a paused upload still keeps the receipt already on its way to this property', async () => {
  const f = await fixture();
  const pending = deferred<{status:number;body:string}>();
  try {
    const id = await recording(f.mapping.spool,'finished',true);
    f.request.mockReturnValueOnce(pending.promise);
    await f.open();
    let final:Promise<void> | undefined;
    await act(async () => { final = f.mapping.sync(); await flush(); });
    expect(f.request).toHaveBeenCalledTimes(1);
    await f.press('Pause uploads');
    await act(async () => {
      pending.resolve({status:200,body:encode(utf8(JSON.stringify({
        home_id:home.id,capture_id:id,final_sequence:1,state:'complete',
        reconstruction:{decision:'commit',reasons:[],world_revision:5,cloud_sync:'complete'},
      })))});
      await final;
    });
    expect(f.text()).toContain('World updated to revision 5');
    expect(f.mapping.savedPasses).toHaveLength(0);
    expect(f.mapping.uploadsPaused).toBe(true);
    await act(async () => { await f.controller.select({...home,id:'other'}); });
    expect(f.text()).not.toContain('World updated');
    expect(f.text()).not.toContain(id);
  } finally { pending.reject(new Error('Test ended')); await f.close(); }
});

test('recent pass results are bounded and dismissal cannot reappear on refresh', async () => {
  const f = await fixture();
  try {
    const committed = await recording(f.mapping.spool,'finished',true);
    f.request.mockResolvedValueOnce({status:200,body:encode(utf8(JSON.stringify({
      home_id:home.id,capture_id:committed,final_sequence:1,state:'complete',
      reconstruction:{decision:'commit',reasons:[],world_revision:4,cloud_sync:'queued'},
    })))});
    const ids:string[] = [];
    for (let i = 0; i < 7; ++i) {
      const id = await recording(f.mapping.spool,'finished',true);
      ids.push(id);
      f.request.mockResolvedValueOnce({status:200,body:encode(utf8(JSON.stringify({
        home_id:home.id,capture_id:id,final_sequence:1,state:'complete',
        reconstruction:{decision:'pending',reasons:['insufficient_frames'],qualified_frames:0},
      })))});
    }
    await f.open();
    await f.press('Retry upload');
    expect(f.mapping.savedPasses).toHaveLength(0);
    expect(f.text().match(/World unchanged/g)).toHaveLength(4);
    expect(f.text().match(/0 of 1 frame qualified/g)).toHaveLength(4);
    expect(f.text()).toContain('World updated to revision 4');
    expect(f.text()).toContain(committed);
    await f.press('Dismiss result for pass '+committed);
    for (const id of ids.slice(-4)) {
      expect(f.text()).toContain(id);
      await f.press('Dismiss result for pass '+id);
    }
    await f.press('Retry upload');
    expect(f.text()).not.toContain('World unchanged');
    expect(f.request).toHaveBeenCalledTimes(8);
  } finally { await f.close(); }
});

test('an offline read cannot block stopping and saving a live pass', async () => {
  const f = await fixture();
  const read = deferred<Awaited<ReturnType<typeof f.controller.api.runtime>>>();
  const runtime = f.controller.getSnapshot().runtime;
  if (!runtime) throw new Error('No current property');
  let refresh:Promise<void> | undefined;
  try {
    await f.open();
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    await f.frame(0);
    const id = f.mapping.active;
    jest.mocked(f.controller.api.runtime).mockReturnValueOnce(read.promise);
    await act(async () => { refresh = f.controller.refresh(); await flush(); });
    expect(f.controller.getSnapshot().busy).toBe(true);
    await f.press('Finish this pass');
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(f.mapping.active).toBeNull();
    expect(f.mapping.savedPasses).toMatchObject([{capture_id:id,state:'finished',pending_frames:1}]);
    expect(f.request).not.toHaveBeenCalled();
  } finally {
    await act(async () => { read.resolve(runtime); await refresh; });
    await f.close();
  }
});

test('interrupted recordings below the frame minimum keep an explicit upload action', async () => {
  const f = await fixture();
  try {
    const id = await recording(f.mapping.spool,'interrupted');
    await f.open();
    expect(f.text()).toContain('This pass is too short to build a map.');
    expect(f.mapping.savedPasses).toMatchObject([{capture_id:id,state:'interrupted'}]);
    expect(f.button('Finish and upload').props.disabled).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('prepare three lens positions once, then explicitly mark and wait for each saved tracked frame', async () => {
  const f = await fixture();
  try {
    await recording(f.mapping.spool, 'interrupted');
    await f.open();
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    expect(f.text()).toContain('Waiting for depth');
    expect(f.text().indexOf('Mark position A')).toBeLessThan(f.text().indexOf('Check controller'));
    await f.press('Paste three positions');
    await f.enter(paste, '0 1.4 0\r\n0, 1.4, 1\r\n−.5\t1.4\t2\n');
    await f.press('Use these positions');
    expect(f.button('Mark position A').props.disabled).toBe(true);
    await f.frame(0);
    expect(f.text()).toContain('This pass · 1 captured · 0 acknowledged · 1 pending');
    expect(f.text()).toMatch(/Encrypted pending frames:\s+2/);
    expect(f.mapping.surveyCount).toBe(0);
    await f.press('Mark position A');
    expect(f.input(position).props.editable).toBe(false);
    await f.frame(1, false);
    expect(f.mapping.surveyCount).toBe(0);
    expect(f.input(position).props.value).toBe('0 1.4 0');
    await f.frame(2);
    await f.press('Mark position A');
    await f.frame(3);
    expect(f.input(position).props.value).toBe('0 1.4 1');
    await f.enter(position,'0 1.4 .999');
    expect(f.button('Mark position B').props.disabled).toBe(true);
    await f.enter(position,'0 1.5 1');
    await f.press('Mark position B');
    await f.frame(4);
    expect(f.input(position).props.value).toBe('-.5 1.4 2');
    await f.press('Mark position C');
    await f.frame(5);
    const saved = f.mapping.spool.passes.find(p => p.capture_id === f.mapping.active);
    expect(saved?.frames.flatMap(frame => frame.metadata.survey_anchor ?? []))
      .toEqual([[0,1.4,0],[0,1.5,1],[-0.5,1.4,2]].map(position_m => ({world_revision:2,position_m})));
    expect(f.request).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('a survey keeps its next positions when a Manager becomes Owner during capture', async () => {
  const f = await fixture();
  try {
    await f.open();
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    const pass = f.mapping.active;
    await f.press('Paste three positions');
    await f.enter(paste,'0 1 0\n0 1 1\n1 1 1');
    await f.press('Use these positions');
    await f.frame(0);
    await f.press('Mark position A');
    await f.frame(1);
    const runtime = f.controller.getSnapshot().runtime;
    if (!runtime) throw new Error('Missing active runtime');
    jest.mocked(f.controller.api.runtime).mockResolvedValue({...runtime, eventSequence:6, home:{...home, role:'owner'}});
    await act(async () => { await f.controller.refresh(); });
    expect(f.controller.getSnapshot().home?.role).toBe('owner');
    expect(f.mapping.active).toBe(pass);
    expect(f.input(position).props.value).toBe('0 1 1');
    await f.press('Mark position B');
    await f.frame(2);
    expect(f.input(position).props.value).toBe('1 1 1');
    expect(f.request).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('a bad paste never overwrites a manual draft or carries over to a later recording', async () => {
  const f = await fixture();
  try {
    await f.open();
    await f.press('Pause uploads');
    await f.press('Start mapping pass');
    await f.frame(0);
    await f.enter(position,'4 1 2');
    await f.press('Paste three positions');
    for (const invalid of ['0 0 0\n2 1 1', '1 2 3\n\n4 5 6\n7 8 9', '1 2 3\n4 5 6\n7 8 9\n1 1 1',
      '0 0 0\n2 1 NaN\n1 2 3', '0 0 0\n1,,2,3\n3 2 1', '0 1 2\n3 4 5\n6 7 −100001']) {
      await f.enter(paste,invalid);
      expect(f.button('Use these positions').props.disabled).toBe(true);
    }
    await f.press('Cancel paste');
    expect(f.input(position).props.value).toBe('4 1 2');
    await f.press('Paste three positions');
    await f.enter(paste,'-100000 1 .0000001\n0 1 2\n100000 1 3');
    await f.press('Use these positions');
    expect(f.input(position).props.value).toBe('-100000 1 .0000001');
    expect(f.button('Mark position A').props.disabled).toBe(false);
    await f.press('Edit three positions');
    expect(f.input(paste).props.value).toBe('-100000 1 .0000001\n0 1 2\n100000 1 3');
    await f.press('Cancel paste');
    const runtime = f.controller.getSnapshot().runtime;
    if (!runtime) throw new Error('Missing survey revision');
    jest.mocked(f.controller.api.runtime).mockResolvedValue({...runtime,worldRevision:3,eventSequence:6});
    await act(async () => { await f.controller.refresh(); });
    expect(f.input(position).props.value).toBe('');
    expect(f.text()).not.toContain('Next ·');
    await f.press('Paste three positions');
    await f.enter(paste,'0 1 0\n0 1 1\n1 1 1');
    await f.press('Use these positions');
    await act(async () => { await f.controller.setForeground(false); });
    expect(f.mapping.active).toBeNull();
    await act(async () => { await f.controller.setForeground(true); });
    await f.press('Start mapping pass');
    expect(f.input(position).props.value).toBe('');
    expect(f.mapping.surveyCount).toBe(0);
    expect(f.request).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('a rejected local grant blocks all delivery and a Viewer cannot see filtered work', async () => {
  const f = await fixture();
  try {
    const drained = await recording(f.mapping.spool,'finished',true);
    const interrupted = await recording(f.mapping.spool,'interrupted');
    const rejected = {error:{code:'mobile_scope_denied',message:'private controller message'}};
    f.request.mockResolvedValueOnce({status:403,body:encode(utf8(JSON.stringify(rejected)))});
    await f.open();
    await f.press('Show awaiting result only');
    await f.press('Check final result for pass ' + drained);
    expect(f.text()).toContain('The controller rejected this pairing');
    expect(f.text()).not.toContain('private controller message');
    expect(f.button('Check final result for pass ' + drained).props.disabled).toBe(true);
    await f.press('Go to local pairing');
    expect(f.text()).not.toContain(drained);
    await f.enter('Local edge HTTPS address','https://replace.test');
    await f.press('Back to saved passes');
    expect(f.input('Local edge HTTPS address').props.value).toBe('https://replace.test');
    expect(f.text()).toContain(drained);
    expect(f.text()).not.toContain(interrupted);
    await f.press('Show all passes');
    for (const label of ['Retry upload','Start mapping pass','Finish and upload'])
      expect(f.button(label).props.disabled).toBe(true);
    await f.enter('Search property passes',interrupted);
    await act(async () => { await f.controller.select({...home,role:'viewer'}); });
    expect(f.text()).not.toContain(drained);
    expect(f.text()).not.toContain(interrupted);
    expect(f.text()).not.toMatch(/Search property passes|Finish and upload|Pair local edge/);
    expect(f.mapping.savedPasses).toHaveLength(2);
    expect(f.request).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
});

test('a late frame acknowledgement invalidates a pending confirmation to discard from Map', async () => {
  const f = await fixture();
  try {
    const id = await recording(f.mapping.spool,'finished');
    await f.open();
    await f.press('Discard saved pass');
    expect(f.dialog.mock.lastCall?.[1]).toContain(id);
    await acknowledge(f.mapping.spool,{home_id:home.id,capture_id:id});
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(f.mapping.savedPasses).toMatchObject([{capture_id:id,pending_frames:0}]);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.controller.getSnapshot().error).toContain('confirm again');
  } finally { await f.close(); }
});

test('Map finds the right recording by issue or pass ID and never retries a hidden sibling', async () => {
  const f = await fixture();
  try {
    const {spool} = f.mapping;
    const failed = await recording(spool,'finished');
    const awaiting = await recording(spool,'finished',true);
    const interrupted = await recording(spool,'interrupted');
    const foreign = await recording(spool,'finished',false,other);
    f.mapping.uploadProblems.set(failed,'Upload expired. Verify the controller.');
    await f.open();
    expect(f.text()).not.toContain(foreign);
    await f.press('Show upload issues only');
    expect(f.text()).toContain(failed);
    expect(f.text()).not.toContain(awaiting);
    await f.enter('Search property passes',' EXPIRED verify ');
    expect(f.text()).toContain(failed);
    await f.enter('Search property passes',interrupted);
    expect(f.text()).toContain('No matching saved passes.');
    await f.press('Reset pass filters');
    await f.press('Show interrupted only');
    expect(f.text()).toContain(interrupted);
    expect(f.text()).not.toContain(failed);
    await f.press('Show all passes');
    await f.enter('Search property passes',awaiting);
    expect(f.text()).toContain('1 of 3 passes · 0 pending frames');
    expect(f.request).not.toHaveBeenCalled();
    await f.press('Check final result for pass ' + awaiting);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.lastCall?.[1]?.url).toContain('/' + awaiting + '/finish');
    expect(f.text()).toContain('Last upload attempt');
    expect(f.mapping.savedPasses).toHaveLength(4);
    await f.press('Pause uploads');
    expect(f.button('Check final result for pass ' + awaiting).props.disabled).toBe(true);
  } finally { await f.close(); }
});

test('a single fully acknowledged pass can fetch a review, change planes and confirm only the displayed digest', async () => {
  const f = await fixture();
  try {
    const id = await recording(f.mapping.spool,'finished',true);
    const digest = 'b'.repeat(64);
    const preview = {
      home_id:home.id, capture_id:id, final_sequence:1, state:'review',
      reconstruction:{decision:'pending', review_digest:digest, qualified_frames:1, voxel_count:102,
        world_revision:2, registration_error_m:0.06,
        preview_points:Array.from({length:512},(_,i) => i === 511 ? [5,1,7] : [1,-2,5])},
    };
    f.request.mockResolvedValueOnce({status:200,body:encode(utf8(JSON.stringify(preview)))});
    await f.open();
    await f.press('Check final result for pass ' + id);
    expect(f.text()).toContain('Top view · sampled extent 4.00 × 2.00 m');
    expect(f.text()).toContain('Showing 128 of 512 samples');
    await f.press('Front view');
    expect(f.text()).toContain('Front view · sampled extent 4.00 × 3.00 m');
    await f.press('Side view');
    expect(f.text()).toContain('Side view · sampled extent 2.00 × 3.00 m');
    expect(f.button('Side view').props.accessibilityState.selected).toBe(true);
    expect(f.request).toHaveBeenCalledTimes(1);
    await f.press('Apply reviewed map');
    expect(f.dialog.mock.lastCall?.[1]).toContain(id);
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(f.request).toHaveBeenCalledTimes(1);
    await f.press('Apply reviewed map');
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(f.request).toHaveBeenCalledTimes(2);
    const body = f.request.mock.lastCall?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Missing reviewed body');
    expect(JSON.parse(Buffer.from(decode(body)).toString())).toEqual({
      capture_id:id, final_sequence:1, review:true, review_digest:digest,
    });
    expect(f.mapping.previews.has(id)).toBe(true);
  } finally { await f.close(); }
});

test('a refreshed candidate in the review filter needs a new approval and starts with the top view', async () => {
  const f = await fixture();
  try {
    const id = await recording(f.mapping.spool,'finished',true);
    const unrelated = await recording(f.mapping.spool,'finished');
    f.mapping.previews.set(id, {
      captureId:id, home:home.id, digest:'a'.repeat(64), base:2, frames:1, voxels:8, errorM:0.01,
      points:[[1,2,3]],
    });
    await f.open();
    await f.press('Show ready to review only');
    expect(f.text()).not.toContain(unrelated);
    await f.press('Front view');
    expect(f.text()).toContain('Front view · sampled extent 0.00 × 0.00 m');
    await f.press('Apply reviewed map');
    const current = f.mapping.previews.get(id);
    if (!current) throw new Error('Missing preview');
    f.mapping.previews.set(id, {...current, digest:'b'.repeat(64), points:[[1,2,3],[3,6,4]]});
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(f.controller.getSnapshot().error).toContain('Review it again');
    expect(f.text()).toContain('Top view · sampled extent 2.00 × 1.00 m');
    expect(f.request).not.toHaveBeenCalled();
    expect(f.mapping.savedPasses).toHaveLength(2);
  } finally { await f.close(); }
});

test('retrying a locked journal finds older passes beyond the visible rows without reading frames', async () => {
  const f = await fixture(true);
  try {
    const records: PassSummary[] = Array.from({length:75},(_,i) => ({
      capture_id:'walk-' + i, home_id:'suite-' + i, created_at:'2026-10-07T12:00:00Z',
      state:i === 71 ? 'interrupted' : 'finished', pending_frames:i, next_sequence:i+2,
    }));
    jest.spyOn(f.mapping,'savedPasses','get').mockReturnValue(records);
    const check = jest.spyOn(f.mapping,'loadSavedPasses').mockRejectedValueOnce(new Error('Private storage detail'));
    jest.mocked(f.device.native.invoke).mockClear();
    await f.open();
    expect(f.text()).toContain('Could not check saved passes');
    expect(f.text()).not.toMatch(/Private storage detail|walk-|Discard from phone/);
    await f.press('Retry storage check');
    await f.enter('Search saved passes','WALK-71 suite-71');
    expect(f.text()).toContain('1 of 75 passes · 71 pending frames');
    expect(f.text()).toContain('walk-71');
    await f.press('Clear search');
    await f.press('Show interrupted only');
    expect(f.text()).toContain('1 of 75 passes · 71 pending frames');
    expect(check).toHaveBeenCalledTimes(2);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.device.native.invoke).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('offline storage narrows identical property IDs by coordinator, transfer state and date without opening a grant', async () => {
  const f = await fixture(true);
  try {
    const {spool} = f.mapping;
    const local = await recording(spool,'interrupted');
    const remote = await recording(spool,'finished',false,other);
    const sent = await recording(spool,'finished',true,other);
    const original = f.mapping.savedPasses;
    jest.mocked(f.device.native.invoke).mockClear();
    await f.open();
    await f.enter('Search saved passes',remote);
    await f.press('Show passes for ' + home.id + ' on ' + other);
    await f.press('Clear search');
    expect(f.text()).not.toContain(local);
    expect(f.text()).toContain(remote);
    expect(f.text()).toContain(sent);
    await f.press('Show unsent only');
    expect(f.text()).toContain(remote);
    expect(f.text()).not.toContain(sent);
    await f.press('Show all passes');
    await f.press('Show acknowledged only');
    expect(f.text()).toContain(sent);
    expect(f.text()).toContain('Check Map for the controller’s final result.');
    expect(f.text()).not.toContain(remote);
    await f.enter('Search saved passes',' SITE ' + new Date(original[2]?.created_at ?? '').toLocaleDateString());
    expect(f.text()).toContain(sent);
    await f.enter('Search saved passes','missing');
    await f.press('Reset pass filters');
    expect(f.text()).toContain('3 of 3 passes · 2 pending frames');
    expect(f.mapping.savedPasses).toEqual(original);
    expect(f.mapping.access).not.toHaveBeenCalled();
    expect(f.device.native.subscribe).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(jest.mocked(f.device.native.invoke).mock.calls.every(([operation]) =>
      !operation.startsWith('capture.') && operation !== 'crypto.decrypt')).toBe(true);
  } finally { await f.close(); }
});

test('discarding the last match keeps a different coordinator hidden until the operator clears the property filter', async () => {
  const f = await fixture(true);
  try {
    const local = await recording(f.mapping.spool,'finished');
    const remote = await recording(f.mapping.spool,'finished',false,other);
    await f.open();
    await f.press('Show passes for ' + home.id + ' on Original coordinator');
    await f.press('Discard from phone');
    expect(f.dialog.mock.lastCall?.[1]).toContain(local);
    await act(async () => { f.dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(f.text()).toContain('Saved pass removed from this phone.');
    expect(f.text()).toContain('No matching saved passes.');
    expect(f.text()).not.toContain(remote);
    expect(f.mapping.savedPasses).toMatchObject([{capture_id:remote,coordinator:other,pending_frames:1}]);
    await f.press('Show all properties');
    expect(f.text()).toContain(remote);
    expect(f.text()).not.toContain(local);
    expect(f.request).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
