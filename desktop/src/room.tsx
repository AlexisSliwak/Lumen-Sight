import {useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref} from 'react';
import {Activity, ArrowRight, Box, Camera, Check, ChevronRight, CircleAlert, Eye, Layers3, Lightbulb,
  Map, Pause, RefreshCw, ScanLine, Settings2, ShieldCheck, SlidersHorizontal, Users} from 'lucide-react';
import type {Action, ActivationReadiness, HomeLiveConnectionState, RoomPlan, RuntimeSnapshot, SightReport} from './contracts';
import {activationExamples, activationStep} from '../../shared/activation';
import type {ActivationExample} from '../../shared/contracts';
import {matchWords} from '../../shared/live-status';
import {returnDescription, returnLabels} from '../../shared/light-overrides';
import {Dialog, FilterInput, message} from './forms';
import './overview.css';

type Point = readonly [number, number, number];
type Fixture = RuntimeSnapshot['lights'][number];
type Zone = RoomPlan['zones'][number];
const zoneFilters = [['all','All'], ['active','Active'], ['inactive','Inactive'], ['missing','No reading']] as const;
type ZoneFilter = typeof zoneFilters[number][0];
type Ray = SightReport['zones'][number];
type Act = (action: Action, activationCurrent?: () => boolean) => void;
const title = (value: string) => value.replaceAll('_', ' ');
const short = (value: string) => value.length > 24 ? value.slice(0,21) + '…' : value;
const states = {clear: 'Clear sightline', blocked: 'Path blocked', uncertain: 'Uncertain path',
  empty: 'No current sightline', out_of_view: 'Outside field of view'};

function useMonitor(home: string, revision: number, edgeId: string | null, attempt: number) {
  const [model, setModel] = useState<{writer: string; plan: RoomPlan}>();
  const [evidence, setEvidence] = useState<SightReport>();
  const [notice, fail] = useState('');
  const [conflict, setConflict] = useState(false);
  useEffect(() => {
    setModel(undefined);
    setEvidence(undefined);
    setConflict(false);
    fail('');
    if (!edgeId) return;
    const writer = edgeId;
    let stopped = false, pending = false, ready = false;
    let delay = 1000;
    let next: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    function retry(reason: string) {
      clearTimeout(expiry);
      setEvidence(undefined);
      fail(reason + ' Trying again…');
      next = setTimeout(read, delay);
      delay = Math.min(delay * 2, 30_000);
    }
    async function read() {
      if (pending || stopped || document.hidden) return;
      pending = true;
      try {
        if (!ready) {
          const plan = await window.lumen.plan(home);
          if (stopped || document.hidden) return;
          if ('temporarilyUnavailable' in plan) return retry(plan.temporarilyUnavailable);
          if (plan.worldRevision !== revision) {
            stopped = true;
            setConflict(true);
            fail('The coordinator and controller have different world revisions.');
            return;
          }
          setModel({writer, plan});
          fail('');
          if (!plan.installed || !plan.zones.length) { stopped = true; return; }
          ready = true;
        }
        const start = performance.now();
        const report = await window.lumen.sight(home);
        if (stopped || document.hidden) return;
        if ('temporarilyUnavailable' in report) return retry(report.temporarilyUnavailable);
        if (report.worldRevision !== revision) {
          stopped = true;
          setEvidence(undefined);
          setConflict(true);
          fail('Local geometry has changed. Refresh the room.');
          return;
        }
        clearTimeout(expiry);
        const remaining = report.ageMs === null ? 0 : 5000 - report.ageMs - (performance.now() - start);
        setEvidence(remaining > 0 ? report : undefined);
        if (remaining > 0) expiry = setTimeout(() => setEvidence(undefined), remaining);
        fail('');
        delay = 1000;
        next = setTimeout(read, delay);
      } catch (error) {
        if (!stopped) {
          stopped = true;
          setEvidence(undefined);
          fail(message(error));
        }
      } finally { pending = false; }
    }
    function resume() {
      clearTimeout(next);
      clearTimeout(expiry);
      setEvidence(undefined);
      if (!document.hidden) void read();
    }
    document.addEventListener('visibilitychange', resume);
    void read();
    return () => {
      stopped = true;
      clearTimeout(next);
      clearTimeout(expiry);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [home, revision, edgeId, attempt]);
  const plan = model?.writer === edgeId && model.plan.homeId === home && model.plan.worldRevision === revision
    ? model.plan : undefined;
  return {plan, report: plan && evidence?.worldRevision === revision ? evidence : undefined, notice, conflict};
}

function pathPoints(ray?: Ray): Point[] {
  return ray?.origin && ray.target
    ? [ray.origin, ...(ray.reflection ? [ray.reflection] : []), ray.target] : [];
}

function Plan({plan, snapshot, zone, ray, choose, current}: {
  current: boolean;
  plan: RoomPlan; snapshot: RuntimeSnapshot; zone: Zone | undefined; ray: Ray | undefined; choose: (z: Zone) => void;
}) {
  const sectionsById = useMemo(() => new globalThis.Map(plan.sections.map(s => [s.id,s])), [plan]);
  const floor = sectionsById.get(zone?.sectionId ?? '')?.floorId ?? plan.sections[0]?.floorId;
  const {sections, zones, point, scale} = useMemo(() => {
    const sections = plan.sections.filter(s => s.floorId === floor);
    const zones = plan.zones.filter(z => (sectionsById.get(z.sectionId)?.floorId ?? floor) === floor);
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    function include([x,,z]: Point) {
      left = Math.min(left,x); right = Math.max(right,x); top = Math.min(top,z); bottom = Math.max(bottom,z);
    }
    for (const s of sections) s.polygon.forEach(include);
    for (const z of zones) { include(z.min); include(z.max); }
    if (left === Infinity) { left = top = 0; right = bottom = 1; }
    const scale = Math.min(680 / Math.max(1, right-left), 336 / Math.max(1, bottom-top));
    const point = ([x,,z]: Point) => ({x: 395 + (x-(left+right)/2)*scale, y: 213 + (z-(top+bottom)/2)*scale});
    return {sections, zones, point, scale};
  }, [floor, plan, sectionsById]);
  const active = useMemo(() => new Set(snapshot.zones.filter(z => z.active).map(z => z.id)), [snapshot.zones]);
  const line = (points: Point[]) => points.map(p => {
    const {x,y} = point(p);
    return `${x},${y}`;
  }).join(' ');
  const sight = pathPoints(ray);
  const source = ray?.origin ? point(ray.origin) : undefined;
  const target = ray?.target ? point(ray.target) : undefined;
  const visible = ray?.state === 'clear';
  return <svg className="plan" viewBox="0 0 790 435" aria-label="Plan view of the installed property">
    <defs>
      <pattern id="floor" width="28" height="14" patternUnits="userSpaceOnUse">
        <rect width="28" height="14" fill="#263432"/>
        <path d="M0 0h28M0 7h28M0 0v7m14 0v7" fill="none" stroke="#334340" strokeWidth=".65"/>
      </pattern>
      <radialGradient id="halo"><stop stopColor="#ffcf7d" stopOpacity=".53"/><stop offset="1" stopColor="#ffcf7d" stopOpacity="0"/></radialGradient>
    </defs>
    {sections.map(s => <g key={s.id}>
      <polygon points={line(s.polygon)} fill="url(#floor)" stroke={s.confirmed ? '#7a918b' : '#576565'}
        strokeWidth="4" strokeLinejoin="round" strokeDasharray={s.confirmed ? '' : '6 4'}/>
      {s.polygon[0] && <text {...point(s.polygon[0])} dy="-10" fill="#aabbb7" fontSize="12">{short(s.name)}</text>}
    </g>)}
    {zones.map(z => {
      const {x, y} = point(z.min), end = point(z.max);
      const w = Math.max(5,end.x-x), h = Math.max(5,end.y-y);
      const focus = zone?.id === z.id;
      return <g key={z.id} role="button" tabIndex={0} aria-label={z.id} aria-pressed={focus}
        className="plan-zone" onClick={() => choose(z)} onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(z); }
        }}>
        {current && active.has(z.id) && <circle cx={x+w/2} cy={y+h/2} r={Math.max(w,h,60)} fill="url(#halo)" pointerEvents="none"/>}
        <rect x={x} y={y} width={w} height={h} rx="3" stroke={focus ? '#ffe1aa' : '#799f98'}
          strokeWidth={focus ? 2 : 1} fill={focus ? '#f5c675' : '#84ccbe'} fillOpacity=".16" strokeDasharray={z.confirmed ? '' : '4 4'}/>
        <text x={x+w/2} y={y-9} textAnchor="middle" fontSize="13" fill={focus ? '#ffdf9e' : '#a8c4bc'}>{short(z.id)}</text>
      </g>;
    })}
    {plan.cameras.map(c => <g key={c.id} transform={`translate(${point(c.position).x} ${point(c.position).y})`}>
      <rect x="-7" y="-7" width="14" height="14" rx="3" transform="rotate(45)" stroke="#b4d0f6" fill="#273f54"/>
      <title>{c.id}</title>
    </g>)}
    {!!sight.length && <g pointerEvents="none" stroke={visible ? '#aff8d9' : '#e7b992'} strokeWidth="2">
      <polyline points={line(sight)} fill="none" strokeDasharray={visible ? '' : '5 7'}/>
      {source && <><circle cx={source.x} cy={source.y} r="13" fill="#1a3532"/>
        <circle cx={source.x} cy={source.y} r="4" fill="#aff8d9"/></>}
      {target && <circle cx={target.x} cy={target.y} r="5" fill="#22413b"/>}
    </g>}
    <path d={`M26 404v7m0-3h${Math.min(scale, 170)}v-4v7`} stroke="#98aaa5" fill="none"/>
    <text x="26" y="426" fontSize="11" fill="#a5b9b4">{(Math.min(scale,170)/scale).toFixed(1)} m</text>
  </svg>;
}

function Profile({ray, zone}: {ray: Ray | undefined; zone: Zone}) {
  const points = pathPoints(ray);
  if (!points.length) return <div className="empty-state"><ScanLine/>No recent ray with a measured origin and target.</div>;
  let length = 0;
  const path = points.map((p,i) => {
    const prior = points[i-1];
    if (prior) length += Math.hypot(p[0]-prior[0],p[2]-prior[2]);
    return {distance:length, y:p[1]};
  });
  const base = Math.min(zone.min[1],...points.map(p => p[1]));
  const height = Math.max(2, zone.max[1]-base,...points.map(p => p[1]-base));
  const py = (v: number) => 344 - 237*(v-base)/height;
  const px = (d: number) => 105 + 560*d/Math.max(.001,length);
  return <svg className="plan" viewBox="0 0 790 435" aria-label="Elevation along the measured path">
    {[0,1,2,3,4].map(i => {
      const altitude = base + i * height / 4;
      return <g key={i}>
        <path d={`M79 ${py(altitude)}H724`} stroke="#3a494a" strokeDasharray="3 7"/>
        <text x="67" y={py(altitude)+4} textAnchor="end" fill="#a5b9b4" fontSize="12">{altitude.toFixed(2)} m</text>
      </g>;
    })}
    <path d="M67 362H723" stroke="#506764"/>
    <rect x={px(length)-45} y={py(zone.max[1])} width="90" height={Math.max(2,py(zone.min[1])-py(zone.max[1]))}
      stroke="#e5bf7d" strokeDasharray="5 4" fill="#ddb87c" fillOpacity=".13"/>
    <polyline points={path.map(p=>`${px(p.distance)},${py(p.y)}`).join(' ')} stroke={ray?.state === 'clear' ? '#9aeacb' : '#efb88d'}
      strokeWidth="2.5" fill="none" strokeDasharray={ray?.state === 'clear' ? '' : '6 6'}/>
    {path.map((p,i) => <g key={i}>
      <circle cx={px(p.distance)} cy={py(p.y)} r="6" fill="#9aeacb"/>
      <text x={px(p.distance)}
        y={i === path.length-1 ? Math.min(py(zone.max[1]), py(p.y))-19 : py(p.y)-21}
        textAnchor={i === 0 || length < .001 ? 'start' : 'middle'} fill="#dceae4" fontSize="14">
        {i === 0 ? ray?.policy === 'legacy' ? 'Origin' : 'Eye' : i === path.length-1 ? 'Target' : 'Reflection'} · {p.y.toFixed(2)} m
      </text>
    </g>)}
    <text x="395" y="389" fill="#a5b9b4" fontSize="14" textAnchor="middle">{length.toFixed(2)} m horizontal · World elevations</text>
  </svg>;
}

function sightDetail(ray?: Ray): string {
  if (!ray) return 'Only recent observations from the local controller appear here.';
  if (ray.state === 'empty') return 'No observer in this frame.';
  if (!ray.origin) return 'Eye position unavailable for this frame.';

  const parts = [`Origin Y ${ray.origin[1].toFixed(2)} m.`];
  if (ray.reflection) parts.push('Reflected path.');
  if (ray.blockerId) parts.push(`Blocked by ${ray.blockerId}.`);
  if (ray.policy === 'reachable' || ray.policy === 'in_view') {
    parts.push(ray.calibrated ? 'Measured calibration' : 'Calibration unconfirmed');
    if (ray.errorM !== null) parts.push(`· ±${(100*ray.errorM).toFixed(0)} cm`);
  }
  return parts.join(' ');
}

function Inspector({snapshot, fixture, ray, act, control, zone, selectedZone, current, assignmentChanged,
  assigned, selectZone, reviewZones, heading}: {
  current: boolean;
  assignmentChanged: boolean;
  fixture: Fixture | undefined; ray: Ray | undefined; act: Act; control: boolean;
  zone: Zone | undefined;
  snapshot: RuntimeSnapshot;
  selectedZone: RuntimeSnapshot['zones'][number] | undefined;
  assigned: ReadonlySet<string>;
  heading: Ref<HTMLHeadingElement>;
  selectZone: (id: string) => void;
  reviewZones: (filter: ZoneFilter) => void;
}) {
  const modes = [['auto','Auto','auto'], ['on','Force on','forced_on'], ['off','Force off','forced_off']] as const;
  const now = ray?.state === 'clear';
  const policy = ray && ray.policy !== 'unknown' ? title(ray.policy) : '';
  const {homeId, cameras, occupancy, zones} = snapshot;
  let active = 0, missing = assigned.size;
  let activeZone: RuntimeSnapshot['zones'][number] | undefined;
  for (const reading of zones) {
    if (reading.homeId !== homeId || !assigned.has(reading.id)) continue;
    --missing;
    if (reading.active) { ++active; activeZone = reading; }
  }
  // Zone activity alone cannot tell us whether a light accepts inferred occupancy.
  const activity = !current || !assigned.size ? 'Unknown' :
    active ? active + ' active' : missing ? 'Unknown' : 'None active';
  const camera = ray?.cameraId ? cameras.find(c => c.homeId === homeId && c.id === ray.cameraId) : undefined;
  // Live zone events can omit the section. The installed plan is revision-checked by useMonitor.
  const sectionId = zone?.sectionId ?? selectedZone?.sectionId;
  const section = sectionId && selectedZone?.reasons.includes('blind_occupancy')
    ? occupancy.find(s => s.homeId === homeId && s.sectionId === sectionId) : undefined;
  const zoneId = selectedZone?.id ?? zone?.id;
  const linked = !fixture && zoneId && snapshot.lights.some(l => l.homeId === homeId && l.zoneIds.includes(zoneId));
  return <aside className="inspector card">
    <div className="row spread"><div><span className="eyebrow">Selected fixture</span>
      <h2 ref={heading} tabIndex={-1}>{fixture?.displayName ?? 'No fixture selected'}</h2>
      {fixture && <small>{fixture.entityId}{!fixture.managed && ' · Unmanaged'}</small>}</div>
      <div className={current && fixture?.reportedState === 'on' ? 'symbol lit' : 'symbol'}><Lightbulb size={23}/></div>
    </div>
    <div className={now ? 'evidence lit-ray' : 'evidence'}>
      <div className="row"><Eye size={18}/><strong>{ray ? states[ray.state] : 'No fresh sight data'}</strong></div>
      <p>{sightDetail(ray)}</p>
      {(policy || ray?.cameraId) && <small>{policy}{policy && ray?.cameraId && ' · '}
        {current && camera
          ? <button className="plain" aria-label={'Review camera ' + camera.name + ' · ' + camera.id}
            onClick={() => act({key:'cameras', label:'Review camera', target:camera.id})}>
            {camera.name === camera.id ? camera.name : camera.name + ' · ' + camera.id} <ArrowRight size={13}/>
          </button>
          : ray?.cameraId}
      </small>}
    </div>
    {current && section && <button className="plain section-link"
      onClick={() => act({key:'occupancy', label:'Review section', target:section.sectionId})}>
      Occupancy · {section.name} <ArrowRight size={13}/>
    </button>}
    {fixture ? <>
      <dl>
        {(zone || selectedZone) && <><dt>Selected zone</dt><dd>{current && selectedZone ? title(selectedZone.transition) : 'Unknown'}</dd></>}
        <dt>Assigned zones</dt><dd>{activity}</dd>
        <dt>{current ? 'Desired' : 'Last desired'}</dt><dd>{fixture.desiredOn ? 'On' : 'Off'}</dd>
        <dt>{current ? 'Reported' : 'Last report'}</dt><dd className={current && fixture.reportedState === 'on' ? 'amber' : ''}>{fixture.reportedState}</dd>
        <dt>Connection</dt><dd>{!current ? 'Unknown' : fixture.connected ? 'Connected' : 'Disconnected'}</dd>
        <dt>Control</dt><dd>{title(fixture.overrideMode)}</dd>
        {fixture.overrideMode !== 'auto' && <><dt>Return to Auto</dt><dd>{returnDescription(fixture.overrideUntil)}</dd></>}
      </dl>
      {!current && <small className="amber">Last known state. Waiting for a live controller.</small>}
      {current && active === 1 && activeZone && !selectedZone?.active &&
        <small className="mint">Another assigned zone is active.
          <button className="plain calling-zone" onClick={() => selectZone(activeZone.id)}>{activeZone.name} <ArrowRight size={13}/></button>
        </small>}
      {current && (active > 1 || missing > 0) && <div className="row wrap zone-summary">
        {active > 1 && <button className="plain" aria-haspopup="dialog" onClick={() => reviewZones('active')}>
          {active} active zones <ArrowRight size={13}/>
        </button>}
        {missing > 0 && <button className="plain missing-zones" aria-haspopup="dialog" onClick={() => reviewZones('missing')}>
          {missing} {missing === 1 ? 'zone' : 'zones'} with no reading <ArrowRight size={13}/>
        </button>}
      </div>}
      {zone && <small>On delay {zone.onDelayMs/1000}s · Off delay {zone.offDelayMs/1000}s</small>}
      {fixture.lastReason && <small>Last reason · {title(fixture.lastReason)}</small>}
      <small>Observed {fixture.observedAt ? new Date(fixture.observedAt).toLocaleString() : 'never'}</small>
      {fixture.managed && <small>After a wall switch · {returnLabels[fixture.wallSwitchReturn ?? 'manual']}</small>}
      {control && <div className="controls">
        <div className="segmented">
          {modes.map(([key,label,state]) => <button key={key} aria-pressed={fixture.overrideMode === state}
            onClick={() => act({key, label, target: fixture.id, confirm:
              `${label} for ${fixture.displayName}? The reported state changes only after device feedback.`})}>{label}</button>)}
        </div>
        <button className="plain" onClick={() => act({key: 'fixture', label: 'Manage fixture', target: fixture.id})}>
          <Settings2 size={15}/> Assignments and wall switches <ArrowRight size={15}/>
        </button>
      </div>}
    </> : <div className="empty-state">
      {selectedZone && <strong>{selectedZone.name} · {current ? title(selectedZone.transition) : 'Unknown'}</strong>}
      <p>{assignmentChanged ? 'The assignment changed. Select a fixture to review its current zones.' :
        linked ? 'Open Lights in this zone to select a fixture.' :
        zoneId ? 'No fixture is assigned to this zone in the latest report.' :
        'Only explicitly selected lights appear in this property.'}</p>
      <button onClick={() => act({key:'lights', label:'Lights'})}>View lights <ChevronRight size={14}/></button>
    </div>}
  </aside>;
}

function ReviewTarget({example, snapshot, act}: {example: ActivationExample; snapshot: RuntimeSnapshot; act: Act}) {
  const {kind, id} = example;
  const local = (item: {homeId: string}) => item.homeId === snapshot.homeId;
  const target = kind === 'camera' ? snapshot.cameras.find(c => local(c) && c.id === id)?.name
    : kind === 'light' ? snapshot.lights.find(l => local(l) && l.id === id)?.displayName
    : kind === 'section' ? snapshot.occupancy.find(s => local(s) && s.sectionId === id)?.name : undefined;
  if (target && (kind === 'light' || kind === 'camera')) {
    const label = target === id ? id : target + ' · ' + id;
    return <button type="button" className="plain" onClick={() =>
      act({key: kind === 'camera' ? 'cameras' : 'lights', label: 'Review ' + target, target: id})}>
      {label}<ArrowRight size={13}/>
    </button>;
  }
  if (kind === 'model_camera' || kind === 'model_fixture' || kind === 'section') {
    return <small>{kind === 'section' ? 'Section' : kind === 'model_camera' ? 'Model camera' : 'Model fixture'} · {target && target !== id ? target + ' · ' : ''}{id}</small>;
  }
  return null;
}

function Blockers({snapshot, cloud, local, conflict, act}: {
  snapshot: RuntimeSnapshot; cloud: ActivationReadiness | undefined; local: ActivationReadiness | null | undefined;
  conflict: boolean; act: Act;
}) {
  if (conflict) return <div className="blockers">
    <span title="revision_changed_refresh_before_activating"><CircleAlert size={14}/>Refresh the room to review changed settings</span>
  </div>;
  const codes = [...new Set([...(cloud?.blockers ?? []), ...(local?.blockers ?? [])])];
  const examples = activationExamples([...(cloud?.affected ?? []), ...(local?.affected ?? [])], codes);
  return <ul className="blockers" aria-label="Before activation">
    {codes.map(code => {
      const sources = [cloud?.blockers.includes(code) && 'Coordinator', local?.blockers.includes(code) && 'Controller']
        .filter(Boolean).join(' and ');
      const items = examples.filter(example => example.code === code);
      return <li key={code}>
        <span title={code}><CircleAlert size={14}/>{activationStep(code)}</span>
        <small>{sources}</small>
        {items.map(item => <ReviewTarget key={item.kind + ':' + item.id} example={item} snapshot={snapshot} act={act}/>)}
      </li>;
    })}
  </ul>;
}

function Preflight({snapshot, act, recheck, refresh, previous, current, conflict}: {
  current: boolean;
  conflict: boolean;
  snapshot: RuntimeSnapshot; act: Act; recheck: () => void; refresh: () => void;
  previous: string | null | undefined;
}) {
  const {homeId, configRevision, worldRevision, home} = snapshot;
  const [cloud, showCloud] = useState<ActivationReadiness>();
  const [local, showLocal] = useState<ActivationReadiness | null>();
  const [failures, setErrors] = useState<string[]>([]);
  const owner = home.role === 'owner';
  const viewer = home.role === 'viewer';
  useEffect(() => {
    if (viewer) return;
    let closed = false;
    function request(onDevice: boolean) {
      void window.lumen.readiness(homeId, onDevice).then(result => {
        if (closed) return;
        if (onDevice && result === null) { showLocal(null); return; }
        if (!result || result.homeId !== homeId) throw new Error('Unexpected property. Refresh the view.');
        if (onDevice) showLocal(result); else showCloud(result);
      }).catch(error => {
        if (!closed) setErrors(items => items.concat((onDevice ? 'Controller · ' : 'Coordinator · ') + message(error)));
      });
    }
    const timer = setTimeout(() => {
      request(false);
      if (owner && snapshot.edge.id) request(true);
      else showLocal(null);
    }, 150);
    return () => { closed = true; clearTimeout(timer); };
  }, [homeId, viewer, owner, snapshot.edge.id]);
  const changed = conflict || [cloud, local].some(r => r && (r.worldRevision !== worldRevision || r.configRevision !== configRevision));
  const blocked = changed || !!cloud?.blockers.length || !!local?.blockers.length;
  const isActive = home.appliedLifecycle === 'active';
  const ready = current && cloud?.canActivate && !blocked &&
    !failures.length && (local === null || local?.canActivate === true);
  // A dialog outlives the readiness checks behind it. Replacing this instance
  // or losing readiness requires a new review, even if the next checks pass.
  const reviewed = useRef(false);
  useLayoutEffect(() => () => { reviewed.current = false; }, [ready]);
  if (viewer) return null;
  return <div className="card preflight">
    <div className="row spread wrap">
      <div className="row"><ShieldCheck className="mint" size={19}/><h3>Automation</h3>
        <small>Requested {home.lifecycle} · {home.lifecycleStatus ?? 'unconfirmed'}</small></div>
      {owner && <div className="row wrap">
        {previous && !isActive && <button className="ghost" onClick={() => act({
          key:'restore', target: previous, label:'Restore previous world',
          confirm:`Republish the retained world (${previous.slice(0,12)}…) as revision ${worldRevision+1}? Check camera alignment and assignments again after restoring.`,
        })}>Restore previous world</button>}
        <button className="ghost" disabled={!snapshot.edge.id || local === null} onClick={() => act({key:'pause', label:'Pause locally', target:String(local?.configRevision ?? configRevision),
          confirm:'Tell the local controller to enter Shadow now? Physical automation stays paused until explicitly reactivated.'})}>
          <Pause size={14}/> Pause locally
        </button>
        <button disabled={!snapshot.edge.id} onClick={() => act({key:'shadow', label:'Request Shadow', confirm:'Request Shadow through the coordinator? Wait for the controller to confirm.'})}>
          Request Shadow
        </button>
        {!isActive && <button className="primary" disabled={!ready} onClick={() => {
          reviewed.current = true;
          act({key:'active', label:'Enable automation',
            confirm:'Enable physical lighting at this property with the reviewed model and fixture assignments?'}, () => reviewed.current);
        }}>Activate</button>}
      </div>}
    </div>
    {isActive ? <small>Last controller receipt · Active at configuration {home.appliedConfigRevision ?? 'unknown'}</small>
      : blocked ? <Blockers snapshot={snapshot} cloud={cloud} local={local} conflict={changed} act={act}/>
      : ready ? <div className="row mint"><Check size={16}/> Ready for Owner review</div>
      : !current ? <small>Waiting for a live connection to the controller.</small>
      : !failures.length && <small>Checking activation requirements…</small>}
    {failures.map(error => <small key={error}>{error}</small>)}
    {!isActive && (blocked || !!failures.length) && <div className="row wrap">
      <button className="plain" onClick={changed ? refresh : recheck}><RefreshCw size={14}/>
        {changed ? 'Refresh room' : 'Check again'}</button>
      {!current && <small>Last known state. Waiting for a live connection to the controller.</small>}
    </div>}
    {home.lifecycleError && <small className="amber">{title(home.lifecycleError)}</small>}
  </div>;
}

function fixtureChange(before: Fixture, after: Fixture): string {
  if (before.entityId !== after.entityId) return 'linked to a different entity';
  if (before.connected === after.connected && before.reportedState === after.reportedState &&
      before.desiredOn === after.desiredOn && before.overrideMode === after.overrideMode) return '';
  const changes = [];
  if (before.connected !== after.connected) changes.push(after.connected ? 'connected' : 'disconnected');
  if (before.reportedState !== after.reportedState) changes.push('reported ' + before.reportedState + ' → ' + after.reportedState);
  if (before.desiredOn !== after.desiredOn) changes.push('desired ' + (after.desiredOn ? 'on' : 'off'));
  if (before.overrideMode !== after.overrideMode) changes.push(title(before.overrideMode) + ' → ' + title(after.overrideMode));
  return changes.join(' · ');
}

type LightChange = Pick<Fixture, 'id' | 'entityId' | 'displayName'> & {detail: string};
type Update = {key: number; summary: string; changes: LightChange[]; total: number};
const changeLimit = 50;

function UpdateDetails({update, listed, inspect}: {
  update: Update; listed: ReadonlyMap<string, string>; inspect: (id: string) => void;
}) {
  const [expanded, expand] = useState(false);
  const {changes} = update;
  const omitted = update.total - changes.length;
  return <p>{update.summary}
    {changes.slice(0, expanded ? changes.length : 3).map(({id, entityId, displayName, detail}) =>
      <small className="history-change" key={id}>
        <span>{displayName} · {detail}</span>
        {listed.get(id) === entityId
          ? <button className="plain" aria-label={'Inspect ' + displayName + ' · ' + entityId}
            onClick={() => inspect(id)}>{entityId} <ArrowRight size={13}/></button>
          : <span>{entityId}</span>}
      </small>)}
    {changes.length > 3 && <button className="plain more-changes" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      {expanded ? 'Show fewer' : 'Show ' + (changes.length - 3) + ' more'}
    </button>}
    {omitted > 0 && <small>{omitted} more {omitted === 1 ? 'change was' : 'changes were'} not kept.</small>}
  </p>;
}

function SessionLog({snapshot, connection, localPause, fixture, inspect}: {
  snapshot: RuntimeSnapshot; connection: HomeLiveConnectionState; localPause: number | null;
  fixture: Fixture | undefined; inspect: (id: string) => void;
}) {
  const [history, record] = useState<Update[]>([]);
  const [open, setOpen] = useState(false);
  const [selectedOnly, selectOnly] = useState(false);
  const sequence = useRef(0);
  const {homeId, lights} = snapshot;
  const previous = useRef<{status: string; lights: ReadonlyMap<string, Fixture>} | undefined>(undefined);
  const status = localPause !== null ? `${connection} · Local Shadow at configuration ${localPause}`
    : `${connection} · ${snapshot.edge.state} · ${snapshot.home.appliedLifecycle ?? 'unconfirmed'}`;
  useEffect(() => {
    const prior = previous.current;
    const changes: LightChange[] = [];
    let total = 0, size = 0, on = 0, added = false, renamed = false;
    function note({id, entityId, displayName}: Fixture, detail: string) {
      if (++total <= changeLimit) changes.push({id, entityId, displayName, detail});
    }
    for (const light of lights) {
      if (light.homeId !== homeId) continue;
      ++size;
      if (light.reportedState === 'on') ++on;
      if (!prior) continue;
      const before = prior.lights.get(light.id);
      if (!before) { added = true; note(light, 'newly listed'); continue; }
      if (before.displayName !== light.displayName) renamed = true;
      const change = fixtureChange(before, light);
      if (change) note(light, change);
    }
    const membershipChanged = added || prior?.lights.size !== size;
    if (!total && !renamed && !membershipChanged && prior?.status === status) return;
    const next = new globalThis.Map<string, Fixture>();
    for (const light of lights) if (light.homeId === homeId) next.set(light.id, light);
    if (prior && membershipChanged) {
      for (const [id, light] of prior.lights) if (!next.has(id)) note(light, 'no longer listed');
    }
    previous.current = {status, lights:next};
    if (prior?.status === status && !total) return;
    const summary = new Date().toLocaleTimeString() + ' · ' + status + ' · ' + on + ' reported on';
    const update = {key:++sequence.current, summary, changes, total};
    record(items => [update, ...items].slice(0, 12));
  }, [homeId, lights, status]);
  const listed = useMemo(() => {
    if (!open) return;
    // A fixture ID can be rebound. Only link to the same Home Assistant entity.
    const ids = new globalThis.Map<string, string>();
    for (const light of lights) if (light.homeId === homeId) ids.set(light.id, light.entityId);
    return ids;
  }, [homeId, lights, open]);
  const updates = listed && selectedOnly && fixture ? history.flatMap(update => {
    const change = update.changes.find(c => c.id === fixture.id && c.entityId === fixture.entityId);
    return change ? [{...update, changes:[change], total:1}] : [];
  }) : history;
  return <details className="card history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Activity size={17}/> Session history <small>{history[0]?.summary}</small><ChevronRight size={16}/></summary>
    {listed && <>
      <div className="row spread wrap">
        <small>Last 12 updates in Overview · Local time · Up to {changeLimit} changes per update<br/>
          Select an entity to inspect its latest reading.</small>
        {fixture && <button className="ghost" aria-pressed={selectedOnly} onClick={() => selectOnly(!selectedOnly)}>
          Selected only · {fixture.displayName}
        </button>}
      </div>
      {!updates.length && <small role="status">No matching changes in the retained history.</small>}
      {updates.map(item => <UpdateDetails key={item.key} update={item} listed={listed} inspect={inspect}/>)}
    </>}
  </details>;
}

function FirstRoom({snapshot,act}: {snapshot:RuntimeSnapshot;act:Act}) {
  const paired = !!snapshot.edge.id && snapshot.edge.state !== 'unpaired';
  const connected = paired && snapshot.edge.state === 'online';
  const steps = [
    {key:'edge',icon:SlidersHorizontal,label:connected ? 'Controller online' : paired ? 'Reconnect your controller' : 'Pair a controller',
      detail:paired ? 'Review its connection and local services.' : 'Use this computer or an existing Linux host.'},
    {key:'model',icon:Box,label:'Map the room',detail:'Open the editor or pair a phone for a guided scan.'},
    {key:'cameras',icon:Camera,label:'Calibrate a camera',detail:'Mark surveyed floor and raised points to estimate eye height.'},
    {key:'lights',icon:Lightbulb,label:'Choose lights and zones',detail:'Select Home Assistant fixtures and confirm where each responds.'},
  ];
  return <div className="card first-room">
    <div className="roadmap">
      <div className="eyebrow">Property setup</div>
      <h2>Bring your first room online</h2>
      {steps.map(({key,icon:Icon,label,detail},i) => <button key={key}
        className={i === Number(connected) ? 'next-step' : ''}
        onClick={() => act({key,label})}>
        <div className="symbol">{i === 0 && connected ? <Check size={19}/> : <Icon size={19}/>}</div>
        <div className="grow"><strong>{label}</strong><small>{detail}</small></div>
        <ChevronRight size={17}/>
      </button>)}
    </div>
    <div className="diagram">
      <div className="row spread">
        <span className="eyebrow">Sightline example</span><small>Illustration</small>
      </div>
      <svg viewBox="0 0 480 304" aria-hidden="true">
        <defs>
          <linearGradient id="walls" x2="0" y2="1">
            <stop stopColor="#799992" stopOpacity=".24"/><stop offset="1" stopColor="#1a2424" stopOpacity=".07"/>
          </linearGradient>
          <radialGradient id="lamp">
            <stop stopColor="#ffcf76" stopOpacity=".44"/><stop offset="1" stopColor="#ffcf76" stopOpacity="0"/>
          </radialGradient>
          <linearGradient id="sight"><stop stopColor="#93efce"/><stop offset="1" stopColor="#ffd995"/></linearGradient>
        </defs>
        <g fill="none" stroke="#79968f" strokeLinejoin="round" strokeWidth="1.2">
          <path fill="#182625" d="m43 190 192-89 204 90-196 95Z"/>
          <path fill="url(#walls)" d="M43 190V104L235 17l204 87v87l-204-90Z"/>
          <path strokeDasharray="5 5" d="M43 104l200 87 196-87m-196 87v95M235 17v84"/>
          <g opacity=".24">
            {Array.from({length:7},(_,i) => <g key={i}>
              <path d={`M${67+i*24} ${179-i*11}l201 94`}/><path d={`M${68+i*25} ${202+i*12}l194-91`}/>
            </g>)}
          </g>
        </g>
        <ellipse cx="340" cy="177" rx="98" ry="79" fill="url(#lamp)"/>
        <g stroke="#f3c075" fill="#f3c075" strokeLinejoin="round">
          <path opacity=".66" fillOpacity=".16" d="m288 163 50-23 50 23v41l-50 23-50-23Z"/>
          <path fillOpacity=".23" d="m288 163 50 23 50-23-50-23Z"/>
          <path fill="none" strokeDasharray="3 4" d="M338 186v41m-50-23 50-24 50 24"/>
        </g>
        <path fill="none" stroke="#82c3ae" strokeDasharray="3 3" d="M143 137v74"/>
        <ellipse cx="143" cy="211" rx="11" ry="5" stroke="#71aa9b" fill="none"/>
        <path d="m143 137 195 26" stroke="url(#sight)" strokeWidth="15" opacity=".07"/>
        <path d="m143 137 195 26" stroke="url(#sight)" strokeWidth="2.3"/>
        <circle cx="143" cy="137" r="15" fill="#89f6ce" fillOpacity=".09" stroke="#89f6ce"/>
        <circle cx="143" cy="137" r="5" fill="#aeffde"/>
        <circle cx="338" cy="163" r="4" fill="#fff0c6"/>
        <g fontSize="13" fontWeight="550" textAnchor="middle">
          <text x="143" y="105" fill="#acf4d9">Eye level</text>
          <text x="338" y="121" fill="#ffda9f">Activation zone</text>
        </g>
      </svg>
      <p>Test how a wall or opening changes the path from an eye to a zone before you connect any devices.</p>
      <button className="plain" onClick={() => act({key:'study',label:'Light study'})}>
        Open light study <ArrowRight size={16}/></button>
    </div>
  </div>;
}

export type RoomSelection = {fixture: string | null; zone: string};

type Related = {kind: 'assigned'; fixture: string; filter: ZoneFilter} | {kind: 'activity'}
  | {kind: 'linked'; zone: string} | {kind: 'overrides'};

function RelatedReadings({target, snapshot, current, choose, close, zoneOptions, act}: {
  act: Act;
  target: Related; snapshot: RuntimeSnapshot; current: boolean; choose: (selection: RoomSelection) => void; close: () => void;
  zoneOptions: ReadonlyMap<string, string>;
}) {
  const [query, filter] = useState('');
  const [show, narrow] = useState<ZoneFilter>(target.kind === 'assigned' ? target.filter : 'all');
  const [limit, expand] = useState(50);
  const results = useRef<HTMLDivElement>(null);
  function resetPage() {
    expand(50);
    if (results.current) results.current.scrollTop = 0;
  }
  const {lights, zones, homeId} = snapshot;
  const {heading, context, rows, counts} = useMemo(() => {
    if (target.kind === 'assigned' || target.kind === 'activity') {
      const fixture = target.kind === 'assigned' ? lights.find(l => l.homeId === homeId && l.id === target.fixture) : undefined;
      const byId = new globalThis.Map(zones.filter(z => z.homeId === homeId).map(z => [z.id, z]));
      const links = new globalThis.Map<string, number>();
      if (target.kind === 'activity') {
        for (const id of zoneOptions.keys()) links.set(id, 0);
        for (const light of lights) {
          if (light.homeId !== homeId) continue;
          for (const id of light.zoneIds) links.set(id, (links.get(id) ?? 0) + 1);
        }
      }
      const ids = target.kind === 'assigned' ? fixture?.zoneIds ?? [] : Array.from(links.keys());
      const counts = {all:ids.length, active:0, inactive:0, missing:0};
      const rows = ids.map(id => {
        const zone = byId.get(id);
        const count = links.get(id);
        const activity = !zone ? 'missing' : zone.active ? 'active' : 'inactive';
        ++counts[activity];
        return {
          id, name: zone?.name ?? id, state: zone ? title(zone.transition) : 'No reading',
          detail: [zone && zone.name !== id && id, zone?.active && 'Active', ...(zone?.reasons.map(title) ?? []),
            count !== undefined && (count === 1 ? '1 linked light' : count + ' linked lights')].filter(Boolean).join(' · '),
          activity,
          selection: {fixture:fixture?.id ?? null, zone:id},
        };
      });
      return {heading:target.kind === 'assigned' ? 'Assigned zones' : 'Zone activity',
        context:target.kind === 'assigned' ? fixture?.displayName ?? target.fixture : snapshot.home.name, rows, counts};
    }
    const linked = target.kind === 'linked';
    const rows = lights.filter(l => l.homeId === homeId &&
      (linked ? l.zoneIds.includes(target.zone) : l.overrideMode !== 'auto')).map(l => ({
      id:l.id, name:l.displayName, state:title(l.overrideMode),
      detail:`${l.entityId} · Reported ${l.reportedState} · Desired ${l.desiredOn ? 'on' : 'off'}${l.connected ? '' : ' · Disconnected'}` +
        (l.overrideMode === 'auto' ? '' : ' · ' + returnDescription(l.overrideUntil)),
      selection:{fixture:l.id, zone:linked ? target.zone : ''},
    }));
    return {heading:linked ? 'Lights in this zone' : 'Light overrides', context:linked ? target.zone : snapshot.home.name, rows, counts:null};
  }, [target, lights, zones, homeId, snapshot.home.name, zoneOptions]);
  const matches = query.trim() ? matchWords(query) : undefined;
  const visible = show === 'all' && !matches ? rows : rows.filter(r =>
    (show === 'all' || ('activity' in r && r.activity === show)) &&
    (!matches || matches([r.id, r.name, r.detail, r.state].join(' '))));
  return <Dialog title={heading} close={close}>
    <div className="related-readings palette">
      <div className="row spread wrap">
        <strong>{context}</strong>
        <small role="status">{visible.length} of {rows.length}</small>
        {target.kind === 'overrides' && current && rows.length > 0 && snapshot.home.role !== 'viewer' &&
          <button className="ghost" data-action="resumeAll" onClick={() => {
            close();
            act({key: 'resumeAll', label: 'Resume all', submit: 'Resume all',
              confirm: `Return all ${rows.length} overridden lights in ${context} to Auto, including any hidden by filters? Assigned zones can request light again.`});
          }}>Resume all · {rows.length}</button>}
      </div>
      {!current && <small className="amber">Last known readings. Waiting for a live controller.</small>}
      {counts && <div className="zone-filters">
        <div className="segmented" role="group" aria-label="Filter by zone activity">
          {zoneFilters.map(([key, label]) => <button key={key} data-filter={key}
            aria-pressed={key === show} onClick={() => {narrow(key); resetPage();}}>
            {label} · {counts[key]}
          </button>)}
        </div>
        <small>Pending off counts as active. Turning on counts as inactive. Check each light for its reported state.</small>
      </div>}
      <FilterInput label="Filter readings" placeholder="Find a name, ID or state" value={query}
        change={value => { filter(value); resetPage(); }}/>
      {!visible.length ? <p role="status">{rows.length ? 'No matching readings.' : 'No items in this snapshot.'}</p>
        : <div className="results" ref={results}>
          {visible.slice(0, limit).map(row => <button key={row.id} onClick={() => choose(row.selection)}>
            <span>{row.name}{row.detail && <small>{row.detail}</small>}</span>
            <strong>{row.state}</strong><ChevronRight size={15}/>
          </button>)}
          {visible.length > limit && <button className="plain" onClick={() => expand(limit + 50)}>Show more</button>}
        </div>}
    </div>
  </Dialog>;
}

export function Room({snapshot, connection, localPause = null, act, selection, selectObject, initialElevation = false, saveElevation}: {
  selection: RoomSelection | undefined; selectObject: (selection: RoomSelection) => void;
  initialElevation?: boolean; saveElevation?: (elevation: boolean) => void;
  snapshot: RuntimeSnapshot; connection: HomeLiveConnectionState; localPause?: number | null; act: Act;
}) {
  const id = selection?.fixture;
  const zoneId = selection?.zone ?? '';
  const [related, browse] = useState<Related>();
  const heading = useRef<HTMLHeadingElement>(null);
  const jumpToFixture = useRef(false);
  useLayoutEffect(() => {
    if (jumpToFixture.current) heading.current?.focus();
    jumpToFixture.current = false;
  }, [selection]);
  const [side, setSide] = useState(initialElevation);
  const profile = (next: boolean) => { setSide(next); saveElevation?.(next); };
  const [attempt, retry] = useState(0);
  const [checks, recheck] = useState(0);
  const {homeId, worldRevision, configRevision, home, lights, cameras, edge} = snapshot;
  // Include identities so a different fixture losing feedback invalidates the
  // verdict. Ordinary on/off, occupancy and sight updates need no new request.
  const {unavailable, overrides, hasAssignments} = useMemo(() => {
    const ids = [];
    let overrides = 0;
    let hasAssignments = false;
    for (const light of lights) {
      if (light.homeId !== homeId) continue;
      if (light.zoneIds.length) hasAssignments = true;
      if (light.overrideMode !== 'auto') ++overrides;
      if (light.managed && (!light.connected || (light.reportedState !== 'on' && light.reportedState !== 'off'))) {
        ids.push(light.id);
      }
    }
    return {unavailable:JSON.stringify(ids), overrides, hasAssignments};
  }, [lights, homeId]);
  const calibration = useMemo(() => JSON.stringify(cameras.map(c =>
    [c.id, c.calibrationStatus, c.calibrated, c.eyeCalibrated])), [cameras]);
  const scope = JSON.stringify([homeId, home.role, configRevision, worldRevision,
    home.lifecycle, home.lifecycleStatus, home.appliedLifecycle, edge.id, edge.state, attempt, checks]);
  function refreshRoom() {
    retry(v => v + 1);
    act({key:'overview', label:'Refresh room'});
  }
  const owner = home.role === 'owner';
  const current = localPause === null && connection === 'live' && snapshot.edge.state === 'online';
  const firstRoom = owner && !worldRevision && !lights.length && !snapshot.cameras.length;
  const {plan, report, notice, conflict} = useMonitor(homeId, worldRevision, owner && !firstRoom ? snapshot.edge.id : null, attempt);
  const chosen = lights.find(l => l.homeId === homeId && (id === undefined || l.id === id));
  // Never show controls for a former assignment or silently switch their target.
  const assignmentChanged = !!zoneId && id !== null && !chosen?.zoneIds.includes(zoneId);
  const fixture = assignmentChanged ? undefined : chosen;
  const assigned = new Set(fixture?.zoneIds ?? []);
  const zone = zoneId ? plan?.zones.find(z => z.id === zoneId) :
    plan?.zones.find(z => assigned.has(z.id)) ?? (!fixture ? plan?.zones[0] : undefined);
  const selectedId = zoneId || zone?.id || fixture?.zoneIds[0] || '';
  // The coordinator's readings are available to every role, even without a local plan.
  const {zoneOptions, activeCount} = useMemo(() => {
    const options = new globalThis.Map(plan?.zones.map(z => [z.id, z.id]));
    let activeCount = 0;
    for (const z of snapshot.zones) {
      if (z.homeId !== homeId) continue;
      if (z.active) ++activeCount;
      options.set(z.id, z.name === z.id ? z.name : z.name + ' · ' + z.id);
    }
    return {zoneOptions:options, activeCount};
  }, [homeId, plan, snapshot.zones]);
  const selectedZone = snapshot.zones.find(z => z.homeId === homeId && z.id === selectedId);
  const ray = report?.zones.find(r => r.zoneId === zone?.id);
  function reviewZones(filter: ZoneFilter) {
    if (fixture) browse({kind:'assigned', fixture:fixture.id, filter});
  }
  function selectZone(id: string) {
    const target = assigned.has(id) ? fixture : lights.find(l => l.homeId === homeId && l.zoneIds.includes(id));
    selectObject({fixture: target?.id ?? null, zone: id});
  }
  return <section className="content room">
    <div className="row spread wrap">
      <div><h1>{home.name}</h1>
        <small>{localPause !== null && 'Last sync · '}World {worldRevision} · Configuration {configRevision} · Event {snapshot.eventSequence}</small></div>
      <div className="row wrap">
        {overrides > 0 && <button className="ghost amber light-overrides" aria-haspopup="dialog" onClick={() => browse({kind:'overrides'})}>
          <Lightbulb size={16}/>{current ? 'Overrides' : 'Last known overrides'} · {overrides}
        </button>}
        {(!!zoneOptions.size || hasAssignments) && <button className="ghost zone-activity" aria-haspopup="dialog"
          onClick={() => browse({kind:'activity'})}>
          <Layers3 size={16}/>Zone activity{current && activeCount > 0 && ' · ' + activeCount + ' active'}
        </button>}
        <button className="icon" aria-label="Refresh room" onClick={refreshRoom}><RefreshCw size={16}/></button>
        <button onClick={() => act({key:'model', label:'Property model'})}><Box size={16}/> Open model</button>
      </div>
    </div>
    {firstRoom ? <FirstRoom snapshot={snapshot} act={act}/> : <div className="room-grid">
      <div className="card room-map">
        <div className="row spread wrap">
          <div className="row"><span className="eyebrow">Sightline</span>
            <small className={ray?.state === 'clear' ? 'mint' : ''}>{ray ? states[ray.state] : 'No live ray'}</small>
          </div>
          <div className="segmented">
            <button aria-pressed={!side} onClick={() => profile(false)}><Map size={14}/> Plan</button>
            <button aria-pressed={side} disabled={!zone} onClick={() => profile(true)}><Layers3 size={14}/> Elevation</button>
          </div>
        </div>
        {plan?.installed && (plan.sections.length > 0 || plan.zones.length > 0)
          ? side && zone ? <Profile zone={zone} ray={ray}/> :
            <Plan current={current} plan={plan} snapshot={snapshot} zone={zone} ray={ray} choose={z => selectZone(z.id)}/>
          : <div className="empty-state">
            <div className="symbol"><ScanLine size={30}/></div>
            <h2>{worldRevision ? 'Local plan unavailable' : 'Map your first space'}</h2>
            <p>{!owner ? 'An Owner can bind the controller to inspect local geometry. Select a fixture to review its reported state.'
              : worldRevision ? 'Connect to the local controller to inspect its installed geometry.'
              : 'Pair a controller and map the room with your phone or the model editor. Add zones and select fixtures when you’re ready.'}</p>
            {owner && <button onClick={() => act({key:'edge',label:'Controller'})}>Controller setup <ArrowRight size={15}/></button>}
          </div>}
        {notice && <small className="amber">{notice}</small>}
        {plan?.installed && selectedId && !zone &&
          <small className="amber">{selectedId} is not shown in the installed plan.</small>}
        <div className="selectors">
          <label>Fixture<select value={fixture?.id ?? ''} onChange={e => selectObject({fixture: e.target.value, zone: ''})}>
            {!fixture && <option value="">No fixture</option>}
            {lights.map(light => light.homeId === homeId && <option key={light.id} value={light.id}>{light.displayName}</option>)}
          </select></label>
          <label>Activation zone<select value={selectedId} disabled={!zoneOptions.size}
            onChange={e => selectZone(e.target.value)}>
            {!zoneOptions.has(selectedId) && <option value={selectedId}>{selectedId ? selectedId + ' · Unavailable' : 'Unassigned'}</option>}
            {Array.from(zoneOptions, ([id, label]) => <option value={id} key={id}>{label}</option>)}
          </select></label>
        </div>
        {(selectedId || assigned.size > 0) && <div className="row wrap related">
          {selectedId && <button className="plain" aria-haspopup="dialog" onClick={() => browse({kind:'linked', zone:selectedId})}>
            Lights in this zone <ArrowRight size={13}/>
          </button>}
          {fixture && assigned.size > 0 && <button className="plain" aria-haspopup="dialog"
            onClick={() => reviewZones('all')}>
            Assigned zones · {assigned.size} <ArrowRight size={13}/>
          </button>}
        </div>}
      </div>
      <Inspector current={current} fixture={fixture} zone={zone} snapshot={snapshot} ray={ray} assignmentChanged={assignmentChanged}
        selectedZone={selectedZone} assigned={assigned} selectZone={selectZone} reviewZones={reviewZones} heading={heading}
        control={home.role !== 'viewer' && localPause === null} act={act}/>
    </div>}
    {localPause !== null ? <div className="card preflight">
      <div className="row"><ShieldCheck className="mint" size={19}/><h3>Automation paused locally</h3></div>
      <small>Shadow · Configuration {localPause}. Review activation after the coordinator syncs.</small>
    </div> : <Preflight key={scope + unavailable + calibration} current={current} snapshot={snapshot} act={act}
      recheck={() => recheck(n => n + 1)} refresh={refreshRoom}
      previous={conflict ? null : plan?.previousDigest} conflict={conflict}/>}
    <div className="room-links">
      <button onClick={() => act({key:'lights',label:'Lights'})}><Lightbulb size={17}/>{lights.length} {lights.length === 1 ? 'fixture' : 'fixtures'}</button>
      <button onClick={() => act({key:'cameras',label:'Cameras'})}><Camera size={17}/>{snapshot.cameras.length} {snapshot.cameras.length === 1 ? 'camera' : 'cameras'}</button>
      <button onClick={() => act({key:'occupancy',label:'Occupancy'})}><Users size={17}/>{snapshot.occupancy.length} {snapshot.occupancy.length === 1 ? 'section' : 'sections'}</button>
      <button onClick={() => act({key:'edge',label:'Controller'})}><SlidersHorizontal size={17}/> Controller</button>
    </div>
    <SessionLog key={homeId} snapshot={snapshot} connection={connection} localPause={localPause} fixture={fixture}
      inspect={id => { jumpToFixture.current = true; selectObject({fixture:id, zone:''}); }}/>
    {related && <RelatedReadings target={related} snapshot={snapshot} current={current} zoneOptions={zoneOptions} act={act}
      close={() => browse(undefined)} choose={item => {
        if (related.kind === 'activity') selectZone(item.zone);
        else selectObject(item);
        browse(undefined);
      }}/>}
  </section>;
}
