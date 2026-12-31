import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {
  Activity, ArrowRight, ArrowUpRight, BookOpen, Box, Building2, Camera, CheckCircle2,
  ChevronRight, ChevronsUpDown, CircleAlert, Cloud, Command, Cpu, Eye, Hammer, House, LayoutDashboard,
  Lightbulb, LockKeyhole, Map, PanelLeft, Pin, Plus, Radio, RefreshCw, Search, Server, Settings2, ShieldCheck,
  UserRound, Users, X, type LucideIcon,
} from 'lucide-react';
import type {Action, HomeLiveConnectionState, RuntimeSnapshot, StudioSnapshot, StudioState, WorkspacePage} from './contracts';
import {controllerDescription, liveGroups, matchWords} from '../../shared/live-status';
import {reviewedOverrides, sameOverrides} from '../../shared/light-overrides';
import {correctionDescription, occupancyCorrectionProblem} from '../../shared/occupancy';
import {ApplicationPanel, StudioNotice, UpdateBanner, useSettings} from './application-panel';
import {Atelier} from './atelier';
import {categories, destinations, searchDestinations, type Category, type Destination} from './destinations';
import {Dialog, FilterInput, message, ReviewForm, type Review} from './forms';
import {allReadings, pinLimit, readingKey, scopeReadings, togglePin} from './pinned-readings';
import {Room, type RoomSelection} from './room';
import {Services, useServiceDesk} from './services-panel';
import './room.css';

type Act = (action: Action) => void;
const nav = (key: string, label: string): Action => ({key, label});
const study = nav('study','Light study');
const guide = nav('guide','Operator guide');
const services = nav('services','Services');
const editor = nav('editor','Model editor');
const welcome = nav('welcome','Workspace');
const account = nav('account','Account');
const tools = nav('tools','Application');
const icons = new globalThis.Map<string, LucideIcon>([
  ['welcome', LayoutDashboard], ['start', House], ['homes', Building2], ['overview', Map], ['live', Activity], ['edge', Cpu],
  ['lights', Lightbulb], ['cameras', Camera], ['occupancy', Users], ['services', Server], ['account', UserRound],
  ['identity', Building2], ['sessions', ShieldCheck], ['reviewDeletion', Building2],
  ['tools', Settings2], ['guide', BookOpen], ['editor', Box], ['study', Eye], ['model', Box], ['create', Plus],
  ['pair', Radio], ['doctor', Activity], ['check', RefreshCw], ['install', Hammer], ['phone', Radio],
]);
const pages = new Set(['overview','live','homes','lights','cameras','occupancy','edge','account','tools']);
const inventories = new Set(['homes','lights','cameras','occupancy','identity','householdAccess','sessions','phones','candidates','discover']);
const controller = nav('edge','Controller');
const live = nav('live', 'Live status');
const allItems = {find: '', limited: false};
const listShortcuts = new globalThis.Map([
  ['lights', {label:'Overrides only', empty:'No overrides in this list.', action:''}],
  ['candidates', {label:'Not added', empty:'No more fixtures to add.', action:'add'}],
  ['phones', {label:'Active only', empty:'No active phone sessions.', action:'revokePhone'}],
  ['sessions', {label:'Other sign-ins', empty:'No other sign-ins.', action:'revokeSession'}],
  ['identity', {label:'Owner only', empty:'You do not own any of these households.', action:'create'}],
]);
const accountPages = new Set(['device','deviceComplete','resetSession','register','restartEnrollment','identity','sessions','reviewDeletion','inviteOwner','inviteMember','acceptInvite',
  'householdAccess','removeMember','withdrawInvitation',
  'exportAccount','revokeSession','deleteAccount','prepareReplacement','confirmReplacement','cancelReplacement','checkReplacement']);
const revisionActions = new Set(['active','shadow','classify','assign','on','off','auto','cloud-on','cloud-off','remove',
  'connect','calibrate','pair','release','pause','restore','clear','reconcile','wallSwitch','resumeAll','retireLight']);
const modeActions = new Set(['on','off','auto','wallSwitch']);
const fixtureActions = new Set([...modeActions,'assign','classify']);
const backToRoom = new Set([...fixtureActions,'model','active','shadow','resumeAll']);

function parentSection(screen: string): Action | undefined {
  if (accountPages.has(screen)) return account;
  if (fixtureActions.has(screen) || ['fixture','candidates','add','retireLight'].includes(screen)) return nav('lights','Lights');
  if (['discover','connect','calibrate','remove','cloud-on','cloud-off'].includes(screen)) return nav('cameras','Cameras');
  if (['phones','revokePhone','pair','phone','bind','ha','release'].includes(screen)) return controller;
  if (screen === 'clear' || screen === 'reconcile') return nav('occupancy','Occupancy');
  if (screen === 'exportSnapshot') return live;
  return undefined;
}

function icon(key: string, size = 17) {
  const Icon = icons.get(key) ?? ChevronRight;
  return <Icon size={size}/>;
}

function Welcome({page, act}: {page: WorkspacePage; act: Act}) {
  const quickLinks: [Action,LucideIcon,string,string][] = [[study, Eye, 'Test a sightline', 'Move the eye and change what blocks the path.'],
    [editor, Box, 'Open model editor', 'Draw sections, surfaces and activation zones.'],
    [guide, BookOpen, 'Read the guide', 'Connect your first camera and light.']];
  const login = page.actions?.find(a => a.key === 'login');
  const browser = page.actions?.find(a => a.key === 'device');
  const register = page.actions?.find(a => a.key === 'register');
  const change = page.actions?.find(a => a.key === 'server');
  return <section className="welcome content">
    <div className="hero">
      <div className="introduction">
        <div className="brand-line"><span className="tiny-ray"/>Lighting workspace</div>
        <h1>Set up<br/>your <em>space.</em></h1>
        <p>Make lights respond to what you can see. Map the room, trace the path from eye level, and decide which fixtures take part.</p>
        <div className="row wrap">
          <button className="primary" onClick={() => act(services)}><Server size={16}/> Set up locally</button>
          {change && <button className="ghost" onClick={() => act(change)}><Cloud size={16}/> Connect to server</button>}
        </div>
        <div className="login-row">
          {login && <button className="plain" onClick={() => act(login)}>Sign in</button>}
          {browser && <button className="plain" data-action="device" onClick={() => act(browser)}>
            {browser.label} <ArrowUpRight size={14}/>
          </button>}
          {register && <button className="plain" onClick={() => act(register)}>Create an account</button>}
        </div>
        <div className="endpoint">
          {page.endpoint.startsWith('https://') ? <LockKeyhole size={13}/> : <Server size={13}/>}
          <span>{page.endpoint}{page.description?.startsWith(page.endpoint + '\n') &&
            <><br/>{page.description.slice(page.endpoint.length + 1)}</>}</span>
        </div>
      </div>
      <Atelier open={() => act(study)}/>
    </div>
    <div className="start-list">
      <div className="row spread"><h2>Explore the workspace</h2><small>No sign-in required</small></div>
      <div className="quick">
        {quickLinks.map(([item, Icon, label, detail]) =>
          <button className="launcher" key={item.key} onClick={() => act(item)}>
            <div className="symbol"><Icon size={19}/></div>
            <div className="grow"><h3>{label}</h3><small>{detail}</small></div>
            <ArrowUpRight size={16}/>
          </button>)}
      </div>
    </div>
  </section>;
}

function Buttons({items = [], act, primary = false}: {items: Action[] | undefined; act: Act; primary?: boolean}) {
  return <div className="row wrap">
    {items.map((a,i) => <button onClick={() => act(a)} data-action={a.key} key={a.key + (a.target ?? '')}
      className={primary && !i ? 'primary' : ['remove','release','deleteAccount','revokeSession','revokePhone',
        'withdrawInvitation','removeMember','retireLight'].includes(a.key) ? 'danger' : 'ghost'}>
      {icons.has(a.key) && icon(a.key,15)}{a.label}
    </button>)}
  </div>;
}

function LiveStatus({page, snapshot, connection, act, filters, change, openZone}: {
  page: WorkspacePage; snapshot: RuntimeSnapshot; connection: HomeLiveConnectionState; act: Act;
  filters: typeof allReadings; change: (filters: typeof allReadings) => void; openZone: (id: string) => void;
}) {
  const {issues, query, pinnedOnly, pins, returnTo} = filters;
  const scope = useMemo(() => scopeReadings(snapshot, pins), [snapshot, pins]);
  const {count, rows} = useMemo(() => liveGroups(scope.rows, issues, query,
    pinnedOnly ? item => pins.has(readingKey(item)) : undefined), [scope, pins, pinnedOnly, issues, query]);
  const origin = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!returnTo) return;
    // A resolved issue may have left the list while its details were open.
    (origin.current ?? search.current?.querySelector('input'))?.focus();
    change({...filters, returnTo:''});
  }, []);
  const applied = snapshot.appliedLifecycle === undefined ? snapshot.home.appliedLifecycle : snapshot.appliedLifecycle;
  return <section className="content workspace live-status">
    <div className="row spread wrap">
      <div><span className="eyebrow">{page.homeName}</span><h1>Live status</h1></div>
      <Buttons act={act} items={page.actions}/>
    </div>
    <div className="card detail">
      <strong className={connection === 'live' && snapshot.edge.state === 'online' ? 'mint' : 'amber'}>
        {connection === 'live' ? 'Live · Controller' : 'Last known · ' + connection + ' · Controller was'} {snapshot.edge.state}
      </strong>
      <p>Requested {snapshot.lifecycle} · Applied {applied ?? 'unconfirmed'}</p>
      <small>World {snapshot.worldRevision} · Configuration {snapshot.configRevision} · Event {snapshot.eventSequence}</small>
    </div>
    <div className="row wrap" ref={search}>
      <FilterInput label="Filter readings" placeholder="Find a name, ID, state or issue" value={query}
        change={query => change({...filters, query})}/>
      <button className="ghost" title="Flagged readings across this property" aria-pressed={issues}
        onClick={() => change({...filters, issues:!issues})}>
        {issues ? pinnedOnly || query.trim() ? 'All states' : 'Show all' : 'Issues only'} · {count}
      </button>
      <button className="ghost" aria-label="Pinned only" aria-pressed={pinnedOnly} disabled={!pins.size}
        title="Filter by the readings pinned in this property" onClick={() => change({...filters, pinnedOnly:!pinnedOnly})}>
        <Pin size={14}/> Pinned only · {pins.size}
      </button>
    </div>
    {pins.size > 0 && <div className="pin-note">
      <small>{pins.size >= pinLimit ? 'Pin limit reached. Unpin a reading to add another. ' : ''}
        Pins follow the readings until you leave this property.</small>
      {!!scope.missing.size && <div className="row wrap">
        <small className="amber" role="status">No longer reported</small>
        {[...scope.missing].map(id => <button key={id} className="plain" aria-label={'Unpin ' + id}
          onClick={() => change(togglePin(filters, id))}>{id} <X size={13}/></button>)}
      </div>}
    </div>}
    {!rows.length && <div className="row wrap">
      <p role="status">{query.trim() || pinnedOnly ? 'No readings match these filters.' : 'No flagged readings in this snapshot.'}</p>
      <button className="plain" onClick={() => change({...allReadings, pins})}>Clear filters</button>
    </div>}
    {rows.map(({title, columns, readings, detail}) => <section className="card readings" key={columns[0]}>
      <h2>{title}</h2>
      {detail ? <p>{detail}</p> : <table>
        <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}<th scope="col" className="pin-cell">Pin</th></tr></thead>
        <tbody>{readings.map(item => {
          const {open, name, values, issue, entityId, zoneId} = item;
          const id = entityId ?? open?.target ?? zoneId;
          const label = id && id !== name ? name + ' · ' + id : name;
          const key = readingKey(item);
          const pinned = pins.has(key);
          return <tr key={key}>
            <th scope="row">{open || zoneId ? <button className="plain" aria-label={label}
              ref={key === returnTo ? origin : undefined} onClick={() => {
                change({...filters, returnTo:key});
                if (open) act(open); else if (zoneId) openZone(zoneId);
              }}>
              {name} <ChevronRight size={13}/></button> : name}
              {id && id !== name && <small>{id}</small>}
              {issue && !values.includes(issue) && <small className="amber">{issue}</small>}</th>
            {values.map((value, j) => <td key={columns[j+1]} className={value === issue ? 'amber' : undefined}>{value}</td>)}
            <td className="pin-cell"><button className="icon" aria-pressed={pinned} aria-label={(pinned ? 'Unpin ' : 'Pin ') + label}
              disabled={!pinned && pins.size >= pinLimit} title={pinned ? 'Unpin reading' : 'Pin reading'}
              onClick={() => change(togglePin(filters, key))}><Pin size={16}/></button></td>
          </tr>;
        })}</tbody>
      </table>}
    </section>)}
  </section>;
}

function Workspace({page, screen, act, snapshot, focused, showAll, filters, change, inspect}: {
  focused: string; showAll: () => void; inspect: (id: string) => void;
  filters: typeof allItems; change: (filters: typeof allItems) => void;
  page: WorkspacePage; screen: string; act: Act; snapshot: RuntimeSnapshot | undefined;
}) {
  // A link from Live status or a readiness check always reveals its exact target.
  const {find, limited} = focused ? allItems : filters;
  const query = find.trim();
  // Filter the reviewed inventory, never a newer live snapshot with different controls.
  const shortcut = listShortcuts.get(screen);
  const newer = snapshot && page.capturedSequence !== undefined && snapshot.eventSequence > page.capturedSequence;
  const subset = useMemo(() => shortcut ? page.rows?.filter(row => shortcut.action
    ? row.actions?.some(item => item.key === shortcut.action)
    : row.overrideMode && row.overrideMode !== 'auto') ?? [] : [], [page.rows, shortcut]);
  const rows = useMemo(() => {
    const items = limited ? subset : page.rows ?? [];
    if (focused) return items.filter(row => row.id === focused);
    if (!query) return items;
    const matches = matchWords(query);
    return items.filter(row => matches([row.title, row.detail, row.id].join(' ')));
  }, [page.rows, focused, query, limited, subset]);
  const owner = page.role === 'owner';
  const setup: Action = {key: 'setupEdge', label: 'Set up this computer', fields: [
    {key:'endpoint',label:'Local HTTPS address',initial:'https://127.0.0.1:7341'},
    {key:'code',label:'One-time edge code',kind:'secret', ...(page.pairingFor === 'controller' && page.description ?
      {initial:page.description.split('\n')[0] ?? ''} : {})},
  ]};
  const accountPage = screen === 'account' && !page.signedIn;
  const empty = !rows.length && !focused && !query && !limited && ['homes','cameras','occupancy','lights'].includes(screen);
  const fallback = parentSection(screen) ??
    (page.home ? nav('overview','Overview') : page.signedIn ? nav('homes','Properties') : welcome);
  const refreshesCount = (screen === 'clear' || screen === 'reconcile') && page.actions?.some(a => a.key === 'occupancy');
  const detailPage = !page.localOnly && !pages.has(screen) && !refreshesCount;
  // These service pages also include a plain back action for the native editor.
  const hasBackAction = fixtureActions.has(screen) || ['phones','add','connect','exportSnapshot','retireLight'].includes(screen);
  const actions = hasBackAction ? page.actions?.filter(item => item.key !== fallback.key) : page.actions;
  const fixture = screen === 'fixture' ? page.actions?.find(a => fixtureActions.has(a.key))?.target : undefined;
  const sensitive = page.pairingFor || page.invitationFor || ['device','register','restartEnrollment','prepareReplacement'].includes(screen);
  const compact = !['edge','tools','account','fixture'].includes(screen) && (actions?.length ?? 0) <= 2;
  let description = screen === 'edge' && snapshot?.homeId === page.home ? controllerDescription(snapshot.edge) : page.description;
  const correction = page.correction;
  if (correction && snapshot?.homeId === page.home) {
    const outcome = snapshot.occupancyCorrections?.find(item => item.correctionId === correction.correctionId &&
      item.sectionId === correction.sectionId && item.requestedCount === correction.requestedCount);
    if (outcome || newer) {
      description = correction.label + ' · ' + (outcome ? correctionDescription(outcome)
        : 'Correction accepted. Controller result unavailable. Review the current count.') +
        (correction.cleanupWarning ? '\n' + correction.cleanupWarning : '');
    }
  }
  const body = <>
    {description && <p role={correction ? 'status' : undefined} className={sensitive ? 'sensitive' : 'description'}>{description}</p>}
    {!compact || empty ? <Buttons act={act} items={actions} primary={screen !== 'fixture'}/> : null}
  </>;
  return <section className="content workspace">
    <div className="row spread wrap">
      <div>
        {detailPage ? <button className="crumb" onClick={() => act(fallback)}>{fallback.label} <ChevronRight size={12}/></button> :
          <span className="eyebrow">{page.homeName || (page.localOnly ? 'Local access' : accountPage ? 'Connect' : 'Workspace')}</span>}
        <h1>{page.title}</h1>
      </div>
      {!empty && compact && <Buttons act={act} items={actions} primary/>}
    </div>
    {screen === 'edge' && <div className="card edge-summary"><div className="row"><Cpu className="mint" size={21}/>
      <h2>Property controller</h2></div>{body}
      {owner && <div className="guide-row">
        <h3>Run the controller here</h3>
        <p>Generate a pairing code for this computer, or bind an existing controller. For a phone, use a trusted HTTPS address both devices can reach. The default address works only on this computer.</p>
        <Buttons act={act} items={[setup, {key:'rebind',label:'Reconnect this computer',
          confirm:'Verify the controller on this computer and reconnect its protected credentials to this account?'}, services]}/>
      </div>}
    </div>}
    {screen !== 'edge' && (empty ? <div className="card empty-state"><div className="symbol">{icon(screen,24)}</div>
      <h2>{screen === 'homes' ? 'Create your first property' : page.title}</h2>
      {body}
      {screen === 'homes' && <small>New properties start empty. No demo fixtures or sensors are added.</small>}
    </div> : <div className={page.description || !compact ? 'card detail' : 'compact'}>
      {page.healthy !== undefined && <div className="row">{page.healthy ? <CheckCircle2 className="mint"/> : <CircleAlert className="amber"/>}
        {page.healthy ? 'Installation looks healthy' : 'Review these checks'}</div>}
      {body}
      {page.pairingFor === 'controller' && owner && <Buttons act={act} items={[setup]} primary/>}
      {fixture && <div className="row wrap">
        <small>Refresh after a conflict to review the latest configuration.</small>
        <button className="plain" onClick={() => act({key:'fixture', label:'Refresh fixture', target:fixture})}>
          <RefreshCw size={14}/> Refresh fixture
        </button>
      </div>}
    </div>)}
    {accountPage && <button className="plain" onClick={() => act(services)}>Manage hosting and services <ArrowRight size={16}/></button>}
    {snapshot && ['cameras','lights','occupancy'].includes(screen) &&
      <div className="row wrap"><small role="status" className={newer ? 'amber' : undefined}>
        {newer ? 'New property updates available. Refresh this list to review them.' : 'List captured on open.'}
      </small>
        <button className="plain" aria-label={'Refresh ' + page.title}
          onClick={() => act({key:screen, label:page.title, target:focused})}><RefreshCw size={14}/> Refresh</button></div>}
    {focused && <div className="row wrap">
      <small>{rows.length ? 'Selected item' : 'This item is no longer listed.'}</small>
      {(filters.find || filters.limited) && <button className="plain" data-action="return-filtered" onClick={showAll}>Return to filtered list</button>}
      <button className="plain" onClick={() => {change(allItems); showAll();}}>Show all</button>
      <Buttons act={act} items={[live]}/>
    </div>}
    {!focused && inventories.has(screen) && (!!page.rows?.length || find || limited) && <div className="row wrap">
      <FilterInput label="Filter list" value={find} change={find => change({...filters, find})}
        placeholder={screen === 'identity' ? 'Filter households and properties' : `Filter ${page.title.toLowerCase()}`}/>
      {shortcut && <button className="ghost" aria-pressed={limited} onClick={() => change({...filters, limited:!limited})}>
        {limited ? 'Show all' : shortcut.label} · {subset.length}
      </button>}
      <small role="status">{rows.length} of {page.rows?.length ?? 0}</small>
    </div>}
    {(query || limited) && !rows.length && <div className="row wrap">
      <p role="status">{query ? 'No matching items.' : shortcut?.empty}</p>
      <button className="plain" onClick={() => change(allItems)}>Clear filters</button>
    </div>}
    {rows.length > 0 && <div className="list">
      {rows.map((row,i) => <article key={row.id ?? row.actions?.[0]?.target ?? i} className="line">
        <div className="symbol">{icon(screen,19)}</div>
        <div className="grow"><h3>{row.title}</h3>{row.detail && <p>{row.detail}</p>}
          {screen === 'lights' && row.id && snapshot && <button className="plain" onClick={() => row.id && inspect(row.id)}>
            View in Overview <ArrowRight size={14}/>
          </button>}
        </div>
        <Buttons act={act} items={row.actions}/>
      </article>)}
    </div>}
  </section>;
}

const pageSize = 40;
function CommandMenu({items, page, snapshot, close, go}: {
  items: Action[]; page: WorkspacePage | undefined; snapshot: RuntimeSnapshot | undefined;
  close: () => void; go: (destination: Destination) => void;
}) {
  // Keep the keyboard selection stable across live updates. Recheck the target on navigation.
  const [list] = useState(() => destinations(items, page, snapshot));
  const [category, choose] = useState<Category>('all');
  const kinds = useMemo(() => new Set(list.map(item => item.category)), [list]);
  const [query, update] = useState('');
  const [index, select] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { selected.current?.scrollIntoView({block: 'nearest'}); }, [index, query, category]);
  const matches = useMemo(() => searchDestinations(list, query, category), [list, query, category]);
  const start = Math.floor(index / pageSize) * pageSize;
  const end = Math.min(matches.length, start + pageSize);
  function jump(next: number) {
    select(Math.max(0, Math.min(matches.length - 1, next)));
    input.current?.focus();
  }
  return <Dialog title="Go to" close={close}>
    <div className="palette">
      <label className="search"><Search size={17}/><input ref={input} type="search" aria-label="Find a command or object"
        placeholder={page?.home ? 'Search views, lights, zones, cameras and sections' : 'Search tools and views'}
        value={query} onChange={e => {update(e.target.value); select(0);}}
        role="combobox" aria-expanded="true" aria-controls="destinations" aria-autocomplete="list"
        aria-activedescendant={matches.length ? 'destination-' + index : undefined}
        onKeyDown={e => {
          if (!matches.length || e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            select(value => (value + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
          } else if (e.key === 'PageDown' || e.key === 'PageUp') {
            e.preventDefault();
            jump(index + (e.key === 'PageDown' ? pageSize : -pageSize));
          } else if (e.key === 'Enter' && matches[index]) {
            e.preventDefault();
            go(matches[index].destination);
          }
        }}/>
      </label>
      {kinds.size > 1 && <div className="row wrap scope" role="group" aria-label="Search within">
        {['all' as const, ...kinds].map(kind => <button key={kind} aria-label={categories[kind]} aria-pressed={kind === category}
          onClick={() => {choose(kind); jump(0);}}>{categories[kind]}</button>)}
      </div>}
      <div id="destinations" className="results" role="listbox" aria-label="Destinations">
        {matches.slice(start, end).map((item, i) => <button key={start + i} id={'destination-' + (start + i)}
          role="option" aria-selected={index === start + i} aria-setsize={matches.length} aria-posinset={start + i + 1}
          ref={index === start + i ? selected : undefined} tabIndex={-1} className={index === start + i ? 'current' : ''}
          onClick={() => go(item.destination)}>{icon(item.iconKey)}
          <span>{item.label}{item.detail && <small>{item.detail}</small>}</span><ChevronRight size={14}/>
        </button>)}
      </div>
      {!matches.length && <small role="status">No matches{category !== 'all' && ' in ' + categories[category]}. Try a different name or ID.</small>}
      {matches.length > pageSize && <div className="row spread wrap pages">
        <button disabled={!start} onClick={() => jump(start - pageSize)} title="Page Up">Previous</button>
        <small role="status">{start + 1}–{end} of {matches.length}</small>
        <button disabled={end >= matches.length} onClick={() => jump(end)} title="Page Down">Next</button>
      </div>}
    </div>
  </Dialog>;
}

function App() {
  const [state, set] = useState<StudioState>();
  const [screen, show] = useState('start');
  const [review, ask] = useState<Review & {
    role: WorkspacePage['role']; edgeId: string | null | undefined; activationCurrent: (() => boolean) | undefined;
  }>();
  const [palette, search] = useState(false);
  const [rowId, focusRow] = useState('');
  const [liveFilters, filterLive] = useState(allReadings);
  const [lists, filterList] = useState<Record<string, typeof allItems>>({});
  const [selection, selectObject] = useState<RoomSelection>();
  const settings = useSettings();
  const serviceDesk = useServiceDesk();
  const [retry, offerRetry] = useState<Action>();
  const collapsed = settings.state.value.collapsedSidebar;
  const [connection, setConnection] = useState<HomeLiveConnectionState>('stopped');
  const [error, fail] = useState('');
  const [notice, inform] = useState('');
  const [busy, working] = useState(false);
  const lock = useRef(false);
  const view = useRef<HTMLDivElement>(null);
  const current = useRef('');
  const page = state?.page;
  const snapshot = state?.snapshot;
  const localPause = state?.localPause ?? null;
  const mode = localPause !== null ? 'Local Shadow' : snapshot?.home.appliedLifecycle ?? 'Unconfirmed';
  const home = page?.home ?? '';
  const owner = page?.role === 'owner';
  const signed = !!page?.signedIn;

  function updateRoom({snapshot, localPause}: StudioSnapshot) {
    set(prior => prior && prior.page.home === snapshot.homeId &&
      (!prior.snapshot || prior.snapshot.eventSequence <= snapshot.eventSequence)
      ? {...prior, snapshot, localPause} : prior);
  }

  function navigate(destination: Destination) {
    if (lock.current) return;
    search(false);
    // Returning to the monitored property must keep local pause reachable
    // during an outage. Explicit refresh and retry still go through run().
    if (destination.kind === 'view') {
      if (destination.action.key !== 'overview' || !signed || !home || snapshot?.homeId !== home) return act(destination.action);
    } else {
      const {kind, id} = destination;
      const stale = () => {
        fail('This item changed. Refresh the property and search again.');
        view.current?.scrollTo({top:0});
      };
      if (!signed || !home || home !== destination.home || home !== snapshot?.homeId || home !== snapshot.home.id) return stale();
      if (kind === 'camera' || kind === 'section') {
        return act({key:kind === 'camera' ? 'cameras' : 'occupancy', label:'Open search result', target:id});
      }
      const fixture = snapshot.lights.find(l => l.homeId === home && (kind === 'light' ? l.id === id : l.zoneIds.includes(id)));
      if (kind === 'light' ? !fixture || (destination.entity !== undefined && fixture.entityId !== destination.entity)
        : !snapshot.zones.some(z => z.homeId === home && z.id === id)) return stale();
      selectObject({fixture:fixture?.id ?? null, zone:kind === 'zone' ? id : ''});
    }
    fail(''); inform(''); offerRetry(undefined);
    show('overview');
    view.current?.scrollTo({top:0});
  }

  function act(action: Action, activationCurrent?: () => boolean) {
    if (lock.current) return;
    fail(''); inform(''); offerRetry(undefined); search(false);
    if (action.fields?.length || action.confirm) {
      const inventory = screen === 'fixture' || screen === 'cameras' || screen === 'occupancy';
      const fixture = modeActions.has(action.key)
        ? snapshot?.lights.find(light => light.homeId === home && light.id === action.target) : undefined;
      const overrides = action.key === 'resumeAll' ?
        snapshot?.lights.filter(light => light.homeId === home && light.overrideMode !== 'auto') : undefined;
      ask({action, home, activationCurrent, fixture, role:snapshot?.home.role, edgeId:snapshot?.edge.id,
        overrides,
        worldRevision:action.countReview?.worldRevision ?? snapshot?.worldRevision,
        revision: revisionActions.has(action.key) ? (inventory ? page?.revision : snapshot?.configRevision ?? page?.revision) : undefined});
      return;
    }
    void run(action);
  }

  async function run(action: Action, fields: Record<string,string> = {}) {
    if (lock.current) return;
    lock.current = true;
    working(true);
    const {key, target = ''} = action;
    let completed: {description: string; retry: Action} | undefined;
    fail('');
    try {
      if (review && review.home !== home) throw new Error('The selected property changed. Reopen the action.');
      if (review?.revision !== undefined && snapshot && snapshot.configRevision !== review.revision) {
        throw new Error('Configuration changed while reviewing. Reopen this view before continuing.');
      }
      // A manual or external override can change without a new configuration revision.
      if (modeActions.has(key)) {
        const fixture = snapshot?.lights.find(light => light.homeId === home && light.id === target);
        if (!signed || !home || snapshot?.homeId !== home || localPause !== null ||
            (!owner && page?.role !== 'manager') || snapshot.home.role !== page?.role ||
            !fixture?.entityId || !review?.fixture || snapshot.home.role !== review.role ||
            fixture.entityId !== review.fixture.entityId || fixture.managed !== review.fixture.managed ||
            fixture.overrideMode !== review.fixture.overrideMode || fixture.overrideId !== review.fixture.overrideId) {
          throw new Error('Fixture controls changed. Close this dialog and review the light again.');
        }
        fields.reviewedEntityId = review.fixture.entityId;
        fields.reviewedMode = review.fixture.overrideMode;
        if (review.fixture.overrideId) fields.reviewedOverrideId = review.fixture.overrideId;
        fields.reviewedManaged = String(review.fixture.managed);
        fields.reviewedRole = review.role;
      }
      if (key === 'retireLight' && (!signed || !owner || !home || connection !== 'live' || localPause !== null ||
          snapshot?.homeId !== home || snapshot.home.role !== 'owner' || snapshot.edge.state !== 'online' ||
          !review?.edgeId || snapshot.edge.id !== review.edgeId || snapshot.worldRevision !== review.worldRevision)) {
        throw new Error('Reconnect and review the current light and controller before retiring a selection.');
      }
      if (key === 'resumeAll') {
        const overrides = review?.overrides && reviewedOverrides(review.overrides);
        if (!signed || !home || snapshot?.homeId !== home || connection !== 'live' || localPause !== null ||
            snapshot.edge.state !== 'online' || !review?.edgeId || snapshot.edge.id !== review.edgeId ||
            (!owner && page?.role !== 'manager') || snapshot.home.role !== review.role ||
            !overrides?.length || !sameOverrides(overrides, reviewedOverrides(snapshot.lights.filter(l => l.homeId === home)))) {
          throw new Error('Light overrides changed. Close this dialog and review the property again.');
        }
        fields.reviewedOverrides = JSON.stringify(overrides);
        fields.reviewedEdgeId = review.edgeId;
        fields.reviewedRole = review.role;
      }
      if (key === 'active') {
        if (!signed || !owner || !home || snapshot?.homeId !== home || snapshot.home.role !== 'owner' ||
            connection !== 'live' || localPause !== null || !review?.activationCurrent?.() ||
            !review.edgeId || review.edgeId !== snapshot.edge.id || review.worldRevision !== snapshot.worldRevision) {
          throw new Error('Activation checks changed. Close this dialog and review activation again.');
        }
        fields.reviewedWorldRevision = String(review.worldRevision);
        fields.reviewedEdgeId = review.edgeId;
      }
      if (key === 'clear' || key === 'reconcile') {
        const section = snapshot?.occupancy.find(s => s.homeId === home && s.sectionId === target);
        if (!signed || !home || snapshot?.homeId !== home || (!owner && page?.role !== 'manager') || snapshot.home.role !== page?.role ||
            !review || review.worldRevision !== snapshot.worldRevision || review.edgeId !== snapshot.edge.id ||
            !section || !action.countReview || section.count !== action.countReview.count ||
            occupancyCorrectionProblem(section.coverage, section.inferredOccupancyEnabled)) {
          throw new Error('Refresh Occupancy and review the current section and count again.');
        }
        fields.reviewedWorldRevision = String(action.countReview.worldRevision);
        fields.reviewedCount = String(action.countReview.count);
      }
      if (key === 'server' || key === 'resetSession' || key === 'logout' || key === 'deleteAccount') serviceDesk.clear();
      if (key === 'services' || key === 'tools') {show(key); view.current?.scrollTo({top: 0}); return;}
      if (key === 'study' || key === 'editor' || key === 'guide' || key === 'railway') {
        await window.lumen.open(key);
        return;
      }
      if (key === 'pause') {
        // The existing event stream will reconcile the local receipt. A second
        // request to an unavailable coordinator must not undo this confirmation.
        if (!review?.edgeId || snapshot?.edge.id !== review.edgeId) {
          throw new Error('The selected controller changed. Reopen Pause locally.');
        }
        const room = await window.lumen.pause(home, Number(target), review.edgeId);
        if (current.current !== home) return;
        if ('retryRevision' in room) {
          ask({...review, action: {...action, target: String(room.retryRevision)}});
          fail(`The controller is now at configuration ${room.retryRevision}. Confirm again to pause this configuration.`);
          return;
        }
        updateRoom(room);
        if (room.localPause === null) {
          if (room.snapshot.home.appliedLifecycle === 'shadow') inform('The controller and coordinator confirmed Shadow.');
          else fail('A newer mode superseded this pause. Check the current receipt before retrying.');
        }
        ask(undefined);
        return;
      }
      const localAction = key === 'restore' || key === 'setupEdge' || key === 'rebind';
      if (localAction) {
        if (key === 'restore') {
          if (!snapshot || review?.worldRevision === undefined || review.worldRevision !== snapshot.worldRevision) throw new Error('Review the previous world first.');
          const sync = await window.lumen.restore(home, review.worldRevision, target);
          completed = {description: `World restored locally. Coordinator sync ${sync}.`, retry: nav('overview', 'Retry overview')};
        } else if (key === 'rebind') {
          await window.lumen.rebind(home);
          completed = {description: 'Controller verified and reconnected.', retry: nav('overview', 'Retry overview')};
        } else {
          const code = fields.code ?? '';
          const initial = action.fields?.find(field => field.key === 'code')?.initial;
          // The controller normalizes case and outer whitespace when it claims a code.
          const expiresAtMs = page?.pairingFor === 'controller' && initial?.trim().toUpperCase() === code.trim().toUpperCase()
            ? page.expiresAtMs ?? 0 : undefined;
          if (expiresAtMs !== undefined && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now())) {
            throw new Error('This pairing code expired. Check Controller before requesting a new one.');
          }
          await window.lumen.setupEdge(home, code, fields.endpoint ?? '', expiresAtMs);
          completed = {description: 'Controller paired and bound to this computer.', retry: nav('overview', 'Retry overview')};
        }
        if (current.current !== home) return;
        ask(undefined);
        if (key === 'setupEdge') {
          // Replace the whole code page, including its deadline and actions, before refreshing.
          const receipt = completed;
          set(prior => {
            if (!prior || prior.page.home !== home) return prior;
            const {homeName, endpoint, signedIn, navigation, role, revision} = prior.page;
            return {...prior, page: {title: 'Controller setup complete', ...receipt,
              home, homeName, endpoint, signedIn, navigation, role, revision}};
          });
          show('bind');
          focusRow('');
          view.current?.scrollTo({top: 0});
        } else inform(completed.description);
      } else if (screen === 'bind' && key === 'overview' && page?.retry?.key === key && page.description) {
        // An interrupted retry still belongs to the confirmed setup.
        completed = {description: page.description, retry: page.retry};
      }
      const request = async (name: string, scope: string, selected = '', input: Record<string,string> = {}) => {
        const result = await window.lumen.request({key:name, home:scope, target:selected, fields:input});
        if (scope && current.current !== scope) return undefined;
        if (result.page.home !== current.current || result.page.signedIn !== signed || result.page.endpoint !== page?.endpoint ||
            result.page.role !== page?.role) {
          filterList({});
          filterLive(allReadings);
          selectObject(undefined);
        }
        current.current = result.page.home;
        if ((signed || completed) && !result.page.signedIn) serviceDesk.clear();
        setConnection(result.connection);
        if ('failed' in result.page) {
          if (result.page.home === scope && result.page.signedIn === (completed ? true : signed) &&
              (completed || review || (state && result.page.retry) || (screen === 'overview' && result.snapshot))) {
            if (!review) offerRetry(result.page.retry);
            throw new Error(result.page.description || 'Could not finish the request.');
          }
          set(result); show('failure'); ask(undefined); focusRow(''); selectObject(undefined);
          return undefined;
        }
        return result;
      };
      let result = localAction ? await request('overview', home)
        : await request(key === 'welcome' ? 'account' : key, home, target, fields);
      if (!result) return;
      let next = key;
      if (key === 'retireLight') selectObject(undefined);
      const login = key === 'login' || key === 'verify' || key === 'deviceComplete';
      if (login || backToRoom.has(key)) {
        // The receipt unmounts Room. Keep the accepted target even when the
        // operator used Lights or the default fixture without selecting it.
        if (fixtureActions.has(key) && target && home && result.page.home === home) {
          selectObject(prior => {
            if (prior?.fixture === target && (key !== 'assign' || !prior.zone || fields['zone/' + prior.zone] === 'Yes')) return prior;
            return {fixture: target, zone: ''};
          });
        }
        // Retire the form before refreshing so a retry never replays the action.
        set(result);
        show(key);
        ask(undefined);
        focusRow('');
        view.current?.scrollTo({top: 0});
        next = login ? 'homes' : 'overview';
        completed = login ? {description: 'Signed in.', retry: nav('homes', 'Retry properties')}
          : {description: key === 'model' ? 'The model editor is opening.' : 'Request accepted.', retry: nav('overview', 'Retry overview')};
        result = await request(next, result.page.home);
      } else if (key === 'select' || key === 'create' || localAction) next = 'overview';
      else if (result.page.recovery) next = 'recovery';
      else if (key === 'start') next = result.page.home && result.snapshot ? 'overview' : result.page.signedIn ? 'homes' : 'welcome';
      else if (key === 'logout' || key === 'server' ||
          (key === 'device' && result.page.actions?.some(a => a.key === 'login'))) next = 'account';
      if (!result) return;
      if (result.page.localOnly) next = 'offline';
      focusRow(key === 'cameras' || key === 'occupancy' || key === 'lights' ? target : '');
      set(result);
      show(next);
      ask(undefined);
      if (key === 'setupEdge' && completed) inform(completed.description);
      if (key === 'create') inform('New property created. No devices have been added.');
      if (key === 'model') inform('Opening the property in the model editor.');
      if (key === 'wallSwitch') inform('Wall-switch behavior saved for future changes.');
      else if (modeActions.has(key) || key === 'resumeAll') inform('Control request accepted. Check the reported state for confirmation.');
      view.current?.scrollTo({top:0});
    } catch (err) {
      if (home && current.current !== home) return;
      if (completed) {
        offerRetry(completed.retry);
        const detail = key === 'setupEdge' || key === 'overview' ? 'Overview refresh failed.' : completed.description;
        fail(detail + ' ' + message(err));
      } else fail(message(err));
      if (!review || completed) view.current?.scrollTo({top: 0});
    } finally { lock.current = false; working(false); }
  }

  useEffect(() => {
    const until = page?.expiresAtMs;
    if (until === undefined) return;
    const discardSetup = () => {
      set(prior => {
        if (!prior || prior.page.expiresAtMs !== until) return prior;
        const {expiresAtMs: _expired, pairingFor, invitationFor, ...cleared} = prior.page;
        if (invitationFor) return {...prior, page: {...cleared, title: 'Invitation closed',
          description: 'The private code is hidden. Check household access to review any outstanding invitations.',
          actions: [{key: 'householdAccess', label: 'Manage access', target: invitationFor}, nav('identity', 'Account details')]}};
        if (pairingFor) return {...prior, page: {...cleared, title: 'Pairing code closed',
          description: 'Check Controller before requesting a new code. Closing this view leaves existing pairings in place.',
          actions: []}};
        return {...prior, page: {...cleared, title: 'Replacement setup closed',
          description: 'The private key and codes are no longer displayed. Wait for any pending confirmation before starting again.',
          actions: [nav('identity', 'Account details')]}};
      });
      ask(undefined);
    };
    // Some local views share the last workspace response. Drop the setup when leaving it.
    const inSetup = page?.invitationFor ? screen === 'inviteOwner' || screen === 'inviteMember'
      : screen === (page?.pairingFor === 'controller' ? 'pair' : page?.pairingFor === 'phone' ? 'phone' : 'prepareReplacement');
    if (!inSetup) {discardSetup(); return;}
    const timeout = setTimeout(discardSetup, Math.max(0, Math.min(until - Date.now(), 10 * 60_000)));
    return () => clearTimeout(timeout);
  }, [page?.expiresAtMs, page?.pairingFor, page?.invitationFor, screen]);

  useEffect(() => {
    const unsubscribe = window.lumen.watch(feed => {
      if (feed.home !== current.current) return;
      if (feed.type === 'access-lost') {
        current.current = '';
        setConnection('stopped');
        if (!feed.page.signedIn) serviceDesk.clear();
        set(prior => prior && {version: prior.version, page: feed.page, connection: 'stopped'});
        fail(''); inform(''); offerRetry(undefined); focusRow(''); selectObject(undefined);
        search(false); ask(undefined); filterLive(allReadings); filterList({}); show('failure');
        view.current?.scrollTo({top: 0});
        return;
      }
      if (feed.type === 'state') { setConnection(feed.state); return; }
      if (feed.snapshot.homeId === feed.home) updateRoom(feed);
    });
    void run(nav('start','Workspace'));
    return unsubscribe;
  }, []);

  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing || e.defaultPrevented || busy) return;
      if (e.key.toLowerCase() === 'k' && !review) {
        if (!palette && document.querySelector('dialog[open]')) return;
        e.preventDefault();
        search(open=>!open);
      } else if (e.key.toLowerCase() === 'f') {
        const scope = document.querySelector('dialog[open]') ?? view.current;
        const input = scope?.querySelector<HTMLInputElement>('.search input[type=search]');
        if (input) {
          e.preventDefault();
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener('keydown',listener);
    return () => window.removeEventListener('keydown',listener);
  }, [review, palette, busy]);

  const rooms = (page?.navigation ?? []).filter(a => !['account','tools'].includes(a.key));
  const navItems = signed ? rooms.map(item => item.key === 'edge' ? controller : item) : [welcome];
  const utilities = [services, editor, study, guide];
  const footer = [tools, account];
  const commands = [...navItems,...utilities,...footer];
  if (signed) {
    commands.push(nav('identity', 'Account details'), nav('sessions', 'Active sessions'));
    if (home && owner && snapshot?.home.role === 'owner') commands.push(nav('phones', 'Paired phones'));
  } else {
    // Only include account forms. Selecting a result must never submit it or start approval.
    for (const action of page?.actions ?? []) {
      if (action.fields?.length && ['login','register','verify','server'].includes(action.key)) commands.push(action);
    }
  }
  const currentSection = parentSection(screen)?.key ?? screen;
  const shortcuts = (items: Action[]) => items.map(a => <button className="nav-item" title={a.label}
    aria-label={a.label} key={a.key} aria-current={currentSection === a.key ? 'page' : undefined}
    onClick={() => navigate({kind:'view', action:a})}>
    {icon(a.key,18)}<span>{a.label}</span>
  </button>);

  let content: ReactNode = <div className="empty-state"><img width="48" src="mark.svg" alt="LumenSight"/>
    {error ? <button onClick={() => act(nav('start','Start'))}>Try again</button> : 'Opening studio…'}</div>;
  if (screen === 'services') content = <Services home={home} owner={owner} act={act} desk={serviceDesk}/>;
  else if (screen === 'tools' && state) content = <ApplicationPanel version={state.version} settings={settings} act={act}/>;
  else if (page && screen === 'welcome' && !signed) content = <Welcome page={page} act={act}/>;
  else if (page && snapshot && screen === 'live') content = <LiveStatus key={home} page={page} snapshot={snapshot}
    connection={connection} act={act} filters={liveFilters} change={filterLive}
    openZone={id => navigate({kind:'zone', home, id})}/>;
  else if (snapshot && screen === 'overview') content = <Room key={home} selection={selection} selectObject={selectObject}
    snapshot={snapshot} connection={connection}
    localPause={localPause} act={act} initialElevation={settings.state.value.elevation} saveElevation={elevation => settings.change({elevation})}/>;
  else if (page) content = <Workspace key={screen + '/' + rowId} focused={rowId} showAll={() => focusRow('')}
    filters={lists[screen] ?? allItems} change={filters => filterList(prior => ({...prior, [screen]:filters}))}
    inspect={id => navigate({kind:'light', home, id})} page={page} screen={screen} act={act} snapshot={snapshot}/>;
  return <div className={collapsed ? 'shell condensed' : 'shell'}>
    <header>
      <div className="logo"><img src="mark.svg" alt="" width="32" height="32"/>LumenSight</div>
      <button className="icon sidebar-button" aria-label="Toggle sidebar" aria-pressed={collapsed} onClick={() => settings.change({collapsedSidebar:!collapsed})}><PanelLeft size={16}/></button>
      <button className="context" title={page?.homeName || undefined}
        aria-label={page?.homeName ? 'Switch property · ' + page.homeName : signed ? 'Choose property' : 'Workspace account'}
        onClick={() => act(signed ? nav('homes','Properties') : account)}>
        <House size={16}/><span>{page?.homeName || (signed ? 'Properties' : 'This workspace')}</span><ChevronsUpDown size={14}/>
      </button>
      <div className="spacer"/>
      <button className="jump" aria-label="Search commands" disabled={busy} onClick={() => search(true)}>
        <Search size={15}/><span>Go to…</span><kbd>{navigator.platform.includes('Mac') ? <Command size={11}/> : 'Ctrl'} K</kbd>
      </button>
      {snapshot ? <button className="connection" title={`Event stream · ${connection}`} onClick={() => act(live)}
        disabled={busy} aria-label={`Open live status · ${connection} · ${snapshot.edge.state} · ${mode}`}>
        <span className={snapshot.edge.state === 'online' && connection === 'live' ? 'dot online' : 'dot'}/>
        {connection === 'live' ? snapshot.edge.state : connection} <span className="pill">{mode}</span>
      </button> : <div className="connection"><LockKeyhole size={14}/> {page?.localOnly ? 'Offline' : signed ? 'Signed in' : 'Local workspace'}</div>}
      <button className="icon" aria-label="Open account" onClick={() => act(account)}><UserRound size={18}/></button>
    </header>
    <nav aria-label="Studio">
      <div className="nav-section">{shortcuts(navItems)}</div>
      <div className="nav-section"><div className="nav-label">Tools</div>{shortcuts(utilities)}</div>
      <div className="spacer"/>
      {!signed && <div className="local-note"><ShieldCheck size={17}/> <p>Local by default</p>
        <small>Camera video stays at the property unless you opt in.</small></div>}
      <div className="nav-section bottom">{shortcuts(footer)}</div>
      <div className="version" title={state?.version}>{state?.version.includes('-nightly.')
        ? <>Nightly <span>{state.version.split('-nightly.')[1]?.slice(0,8)}</span></>
        : <>LumenSight <span>v{state?.version}</span></>}</div>
    </nav>
    {screen !== 'tools' && !review && <UpdateBanner settings={settings} busy={busy} review={() => act(tools)}/>}
    <div className="scroll" ref={view} aria-busy={busy}>
      {settings.problem && screen !== 'tools' && <div className="banner alert" role="alert">{settings.problem}</div>}
      {busy && <div role="progressbar" aria-label="Working" className="progress"/>}
      {localPause !== null && <div className="banner" role="status">
        <ShieldCheck className="mint" size={17}/>
        <span>Local controller confirmed Shadow at configuration {localPause}. Waiting for the coordinator to sync.</span>
      </div>}
      {!review && (error || notice) && <div className={error ? 'banner alert' : 'banner'} role={error ? 'alert' : 'status'}>
        {error ? <CircleAlert size={17}/> : <CheckCircle2 size={17}/>}
        <span>{error || notice}</span>
        {retry && <button className="plain" data-action={retry.key} disabled={busy} onClick={() => act(retry)}>{retry.label}</button>}
        <button className="icon" aria-label="Dismiss" onClick={() => {fail(''); inform(''); offerRetry(undefined);}}><X size={16}/></button>
      </div>}
      {screen !== 'services' && !review && serviceDesk.busy && <div className="banner" role="status">
        <Server size={17}/><span>{serviceDesk.busy}…</span>
        <button className="plain" onClick={() => act(services)}>View Services</button>
      </div>}
      {snapshot && (connection !== 'live' || snapshot.edge.state !== 'online') && localPause === null &&
        (screen === 'overview' || screen === 'fixture' || screen === 'edge' || page?.capturedSequence !== undefined) &&
        <div className="banner alert" role="status">Last known state · {connection === 'live'
          ? 'Controller ' + snapshot.edge.state + '. Check its connection.'
          : connection + '. Waiting for the coordinator.'}</div>}
      {content}
    </div>
    {screen !== 'tools' && !review && <StudioNotice settings={settings.state} snapshot={snapshot} connection={connection}/>}
    {review && <ReviewForm review={review} owner={owner} error={error} busy={busy}
      close={() => {if (!busy) {ask(undefined); fail('');}}} submit={fields => void run(review.action,fields)}/>}
    {palette && <CommandMenu key={home} items={commands} page={page} snapshot={snapshot} go={navigate} close={() => search(false)}/>}
  </div>;
}

const container = document.getElementById('app');
if (container) {
  const root = createRoot(container);
  root.render(<App/>);
  window.addEventListener('pagehide', event => {
    if (!event.persisted) root.unmount();
  });
}
