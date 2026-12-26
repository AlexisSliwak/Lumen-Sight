import {useEffect, useRef, useState, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {
  Activity, ArrowRight, ArrowUpRight, BookOpen, Box, Building2, Camera, CheckCircle2,
  ChevronRight, ChevronsUpDown, CircleAlert, Cloud, Command, Cpu, Eye, Hammer, House, LayoutDashboard,
  Lightbulb, LockKeyhole, Map, PanelLeft, Plus, Radio, RefreshCw, Search, Server, Settings2, ShieldCheck,
  UserRound, Users, X, type LucideIcon,
} from 'lucide-react';
import type {Action, HomeLiveConnectionState, RuntimeSnapshot, StudioSnapshot, StudioState, WorkspacePage} from './contracts';
import {liveGroups} from '../../shared/live-status';
import {ApplicationPanel, StudioNotice, UpdateBanner, useSettings} from './application-panel';
import {Atelier} from './atelier';
import {Dialog, message, ReviewForm, type Review} from './forms';
import {Room} from './room';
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
const accountPages = new Set(['device','deviceComplete','resetSession','register','restartEnrollment','identity','sessions','reviewDeletion','inviteOwner','acceptInvite',
  'exportAccount','revokeSession','deleteAccount','prepareReplacement','confirmReplacement','cancelReplacement','checkReplacement']);
const revisionActions = new Set(['active','shadow','classify','assign','on','off','auto','cloud-on','cloud-off','remove',
  'connect','calibrate','pair','release','pause','restore']);
const backToRoom = new Set(['on','off','auto','assign','classify','model','active','shadow']);
function icon(key: string, size = 17) {
  const Icon = icons.get(key) ?? ChevronRight;
  return <Icon size={size}/>;
}

function Welcome({page, act}: {page: WorkspacePage; act: Act}) {
  const quickLinks: [Action,LucideIcon,string,string][] = [[study, Eye, 'Test a sightline', 'Move the eye and change what blocks the path.'],
    [editor, Box, 'Open model editor', 'Draw sections, surfaces and activation zones.'],
    [guide, BookOpen, 'Read the guide', 'Connect your first camera and light.']];
  const login = page.actions?.find(a => a.key === 'login');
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
        <div className="login-row">{login && <button className="plain" onClick={() => act(login)}>Sign in <ArrowRight size={14}/></button>}
          {register && <><span>or</span><button className="plain" onClick={() => act(register)}>Create an account</button></>}
        </div>
        <div className="endpoint"><LockKeyhole size={13}/>{page.endpoint}</div>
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
      className={primary && !i ? 'primary' : ['remove','release','deleteAccount','revokeSession','revokePhone'].includes(a.key) ? 'danger' : 'ghost'}>
      {icons.has(a.key) && icon(a.key,15)}{a.label}
    </button>)}
  </div>;
}

function LiveStatus({page, snapshot, connection, act}: {
  page: WorkspacePage; snapshot: RuntimeSnapshot; connection: HomeLiveConnectionState; act: Act;
}) {
  const [issues, onlyIssues] = useState(false);
  const {count, rows} = liveGroups(snapshot, issues);
  return <section className="content workspace live-status">
    <div className="row spread wrap">
      <div><span className="eyebrow">{page.homeName}</span><h1>Live status</h1></div>
      <Buttons act={act} items={page.actions}/>
    </div>
    <div className="card detail">
      <div className="row spread wrap">
        <strong className={connection === 'live' && snapshot.edge.state === 'online' ? 'mint' : 'amber'}>
          {connection === 'live' ? 'Live' : 'Last known · ' + connection} · Controller {snapshot.edge.state}
        </strong>
        <button className="ghost" aria-pressed={issues} onClick={() => onlyIssues(!issues)}>
          {issues ? 'Show all' : 'Issues only'} · {count}
        </button>
      </div>
      <p>Requested {snapshot.lifecycle} · Applied {snapshot.appliedLifecycle ?? 'unconfirmed'}</p>
      <small>World {snapshot.worldRevision} · Configuration {snapshot.configRevision} · Event {snapshot.eventSequence}</small>
    </div>
    {!rows.length && <p role="status">No flagged readings in this snapshot.</p>}
    {rows.map(({title, columns, readings, detail}) => <section className="card readings" key={columns[0]}>
      <h2>{title}</h2>
      {detail ? <p>{detail}</p> : <table>
        <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{readings.map(({open, name, values, issue}, i) =>
          <tr key={open?.target ?? i}>
            <th scope="row">{open ? <button className="plain" onClick={() => act(open)}>{name} <ChevronRight size={13}/></button> : name}
              {issue && <small className="amber">{issue}</small>}</th>
            {values.map((value, j) => <td key={columns[j+1]}>{value}</td>)}
          </tr>)}</tbody>
      </table>}
    </section>)}
  </section>;
}

function Workspace({page, screen, act, snapshot, focused, showAll}: {
  focused: string; showAll: () => void;
  page: WorkspacePage; screen: string; act: Act; snapshot: RuntimeSnapshot | undefined;
}) {
  const [find, filter] = useState('');
  const query = find.trim().toLowerCase();
  const rows = (page.rows ?? []).filter(row => (!focused || row.id === focused) &&
    (!query || (row.title + ' ' + row.detail).toLowerCase().includes(query)));
  const owner = page.role === 'owner';
  const setup: Action = {key: 'setupEdge', label: 'Set up this computer', fields: [
    {key:'endpoint',label:'Local HTTPS address',initial:'https://127.0.0.1:7341'},
    {key:'code',label:'One-time edge code',kind:'secret', ...(screen === 'pair' && page.description ?
      {initial:page.description.split('\n')[0] ?? ''} : {})},
  ]};
  const accountPage = screen === 'account' && !page.signedIn;
  const empty = !rows.length && !focused && !query && ['homes','cameras','occupancy','lights'].includes(screen);
  const fallback = accountPages.has(screen) ? account : page.home ? nav('overview','Room') : page.signedIn ? nav('homes','Properties') : welcome;
  const detailPage = !pages.has(screen);
  const sensitive = ['device','register','restartEnrollment','prepareReplacement','pair','phone','inviteOwner'].includes(screen);
  const compact = !['edge','tools','account','fixture'].includes(screen) && (page.actions?.length ?? 0) <= 2;
  const body = <>
    {page.description && <p className={sensitive ? 'sensitive' : 'description'}>{page.description}</p>}
    {!compact || empty ? <Buttons act={act} items={page.actions} primary={screen !== 'fixture'}/> : null}
  </>;
  return <section className="content workspace">
    <div className="row spread wrap">
      <div>
        {detailPage ? <button className="crumb" onClick={() => act(fallback)}>{fallback.label} <ChevronRight size={12}/></button> :
          <span className="eyebrow">{page.homeName || (accountPage ? 'Connect' : 'Workspace')}</span>}
        <h1>{page.title}</h1>
      </div>
      {!empty && compact && <Buttons act={act} items={page.actions} primary/>}
    </div>
    {screen === 'edge' && <div className="card edge-summary"><div className="row"><Cpu className="mint" size={21}/>
      <h2>Property controller</h2></div>{body}
      {owner && <div className="guide-row">
        <h3>Run the controller here</h3>
        <p>Generate a pairing code, then choose this computer or enter the HTTPS address of an existing controller.</p>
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
      {screen === 'pair' && owner && <Buttons act={act} items={[setup]} primary/>}
      {screen === 'fixture' && <small>Actions use the configuration reviewed here. Reopen this fixture after a conflict.</small>}
    </div>)}
    {accountPage && <button className="plain" onClick={() => act(services)}>Manage hosting and services <ArrowRight size={16}/></button>}
    {focused && <div className="row"><small>{rows.length ? 'Search result' : 'This item is no longer listed.'}</small>
      <button className="plain" onClick={showAll}>Show all</button></div>}
    {!focused && (page.rows?.length ?? 0) > 4 && <label className="search"><Search size={16}/><input type="search"
      value={find} onChange={e=>filter(e.currentTarget.value)} aria-label="Filter list" placeholder={`Filter ${page.title.toLowerCase()}`}/></label>}
    {query && !rows.length && <p>No matching items.</p>}
    {rows.length > 0 && <div className="list">
      {rows.map((row,i) => <article key={row.actions?.[0]?.target ?? i} className="line">
        <div className="symbol">{icon(screen,19)}</div>
        <div className="grow"><h3>{row.title}</h3>{row.detail && <p>{row.detail}</p>}</div>
        <Buttons act={act} items={row.actions}/>
      </article>)}
    </div>}
    {snapshot && ['cameras','lights','occupancy'].includes(screen) &&
      <div className="row"><small>List captured on open. Refresh for the latest observations.</small>
        <button className="plain" onClick={() => act(nav(screen,page.title))}><RefreshCw size={14}/> Refresh</button></div>}
  </section>;
}

type ObjectLink = {kind: 'light' | 'zone' | 'camera' | 'section'; home: string; id: string};
type Destination = {kind: 'view'; action: Action} | ObjectLink;
type Result = {label: string; detail: string; iconKey: string; destination: Destination};

function destinations(items: Action[], page?: WorkspacePage, snapshot?: RuntimeSnapshot): Result[] {
  const list = items.map((action): Result => ({
    label: action.label, detail: '', iconKey: action.key, destination: {kind: 'view', action},
  }));
  if (!page?.signedIn) return list;
  if (!page.home) {
    for (const row of page.rows ?? []) {
      const action = row.actions?.find(a => a.key === 'select' && a.target);
      if (action) list.push({label: row.title, detail: 'Property', iconKey: 'homes', destination: {kind:'view', action}});
    }
    return list;
  }
  if (snapshot?.homeId !== page.home) return list;
  const add = (kind: ObjectLink['kind'], home: string, id: string, label: string, iconKey: string, detail: string) => {
    if (home === page.home) list.push({label, detail, iconKey, destination: {kind, home, id}});
  };
  for (const l of snapshot.lights) add('light', l.homeId, l.id, l.displayName, 'lights', 'Fixture · ' + l.entityId);
  for (const z of snapshot.zones) add('zone', z.homeId, z.id, z.name, 'overview', 'Zone · ' + z.id);
  for (const c of snapshot.cameras) add('camera', c.homeId, c.id, c.name, 'cameras', 'Camera · ' + c.id);
  for (const s of snapshot.occupancy) add('section', s.homeId, s.sectionId, s.name, 'occupancy', 'Section · ' + s.sectionId);
  return list;
}

function CommandMenu({items, page, snapshot, close, go}: {
  items: Action[]; page: WorkspacePage | undefined; snapshot: RuntimeSnapshot | undefined;
  close: () => void; go: (destination: Destination) => void;
}) {
  // Keep the keyboard selection stable across live updates. Recheck the target on navigation.
  const [list] = useState(() => destinations(items, page, snapshot));
  const [query, update] = useState('');
  const [index, select] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { selected.current?.scrollIntoView({block: 'nearest'}); }, [index, query]);
  const terms = query.trim().toLowerCase().split(/\s+/u);
  const matches: Result[] = [];
  for (const item of list) {
    const id = item.destination.kind === 'view' ? '' : item.destination.id;
    const text = (item.label + ' ' + item.detail + ' ' + id).toLowerCase();
    if (terms.every(term => text.includes(term))) matches.push(item);
    if (matches.length > 40) break;
  }
  const truncated = matches.length > 40;
  if (truncated) matches.pop();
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
          } else if (e.key === 'Enter' && matches[index]) {
            e.preventDefault();
            go(matches[index].destination);
          }
        }}/>
      </label>
      <div id="destinations" className="results" role="listbox" aria-label="Destinations">
        {matches.map((item, i) => <button key={i} id={'destination-' + i} role="option" aria-selected={index === i}
          ref={index === i ? selected : undefined} tabIndex={-1} className={index === i ? 'current' : ''}
          onClick={() => go(item.destination)}>{icon(item.iconKey)}
          <span>{item.label}{item.detail && <small>{item.detail}</small>}</span><ChevronRight size={14}/>
        </button>)}
      </div>
      {!matches.length && <small role="status">No matches. Try a different name or ID.</small>}
      {truncated && <small role="status">Showing the first 40 results. Type more to narrow the list.</small>}
    </div>
  </Dialog>;
}

function App() {
  const [state, set] = useState<StudioState>();
  const [screen, show] = useState('start');
  const [review, ask] = useState<Review & {edgeId: string | null | undefined}>();
  const [palette, search] = useState(false);
  const [rowId, focusRow] = useState('');
  const [selection, selectObject] = useState<{fixture: string | null; zone: string}>();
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
    if (destination.kind === 'view') return act(destination.action);
    const {kind, id} = destination;
    const stale = () => fail('This item changed. Refresh the property and search again.');
    if (!signed || !home || home !== destination.home || home !== snapshot?.homeId) return stale();
    if (kind === 'camera' || kind === 'section') {
      return act({key:kind === 'camera' ? 'cameras' : 'occupancy', label:'Open search result', target:id});
    }
    const fixture = snapshot.lights.find(l => l.homeId === home && (kind === 'light' ? l.id === id : l.zoneIds.includes(id)));
    if (kind === 'light' ? !fixture : !snapshot.zones.some(z => z.homeId === home && z.id === id)) return stale();
    fail(''); inform(''); offerRetry(undefined);
    selectObject({fixture:fixture?.id ?? null, zone:kind === 'zone' ? id : ''});
    show('overview');
    view.current?.scrollTo({top:0});
  }

  function act(action: Action) {
    if (lock.current) return;
    fail(''); inform(''); offerRetry(undefined); search(false);
    if (action.fields?.length || action.confirm) {
      ask({action, home, edgeId:snapshot?.edge.id, worldRevision:snapshot?.worldRevision, revision: revisionActions.has(action.key) ?
        (screen === 'fixture' || screen === 'cameras' ? page?.revision : snapshot?.configRevision ?? page?.revision) : undefined});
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
          await window.lumen.setupEdge(home, fields.code ?? '', fields.endpoint ?? '');
          completed = {description: 'Controller paired and bound to this computer.', retry: nav('overview', 'Retry overview')};
        }
        if (current.current !== home) return;
        ask(undefined);
        inform(completed.description);
      }
      const request = async (name: string, scope: string, selected = '', input: Record<string,string> = {}) => {
        const result = await window.lumen.request({key:name, home:scope, target:selected, fields:input});
        if (scope && current.current !== scope) return undefined;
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
      const login = key === 'login' || key === 'verify' || key === 'deviceComplete';
      if (login || backToRoom.has(key) || key === 'add') {
        // Publish the receipt and retire the form before making a second,
        // independent read. A failure here must never replay the action.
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
      else if (key === 'start') next = result.page.signedIn ? 'homes' : 'welcome';
      else if (key === 'logout' || key === 'server') next = 'account';
      if (!result) return;
      focusRow(key === 'cameras' || key === 'occupancy' || key === 'lights' ? target : '');
      if (next !== 'overview') selectObject(undefined);
      set(result);
      show(next);
      ask(undefined);
      if (key === 'create') inform('New property created. No devices have been added.');
      if (key === 'model') inform('Opening the property in the model editor.');
      if (['on','off','auto'].includes(key)) inform('Control request accepted. Check the reported state for confirmation.');
      view.current?.scrollTo({top:0});
    } catch (err) {
      if (home && current.current !== home) return;
      if (completed) offerRetry(completed.retry);
      fail(completed ? completed.description + ' ' + message(err) : message(err));
      if (!review || completed) view.current?.scrollTo({top: 0});
    } finally { lock.current = false; working(false); }
  }

  useEffect(() => {
    const until = page?.expiresAtMs;
    if (until === undefined) return;
    const discardSetup = () => {
      set(prior => {
        if (!prior || prior.page.expiresAtMs !== until) return prior;
        const {expiresAtMs: _expired, ...cleared} = prior.page;
        return {...prior, page: {...cleared, title: 'Replacement setup closed',
          description: 'The private key and codes are no longer displayed. Wait for any pending confirmation before starting again.',
          actions: [nav('identity', 'Account details')]}};
      });
      ask(undefined);
    };
    // Some local views share the last workspace response. Drop the setup when leaving it.
    if (screen !== 'prepareReplacement') {discardSetup(); return;}
    const timeout = setTimeout(discardSetup, Math.max(0, Math.min(until - Date.now(), 10 * 60_000)));
    return () => clearTimeout(timeout);
  }, [page?.expiresAtMs, screen]);

  useEffect(() => {
    const unsubscribe = window.lumen.watch(feed => {
      if (feed.home !== current.current) return;
      if (feed.type === 'access-lost') {
        current.current = '';
        setConnection('stopped');
        if (!feed.page.signedIn) serviceDesk.clear();
        set(prior => prior && {version: prior.version, page: feed.page, connection: 'stopped'});
        fail(''); inform(''); offerRetry(undefined); focusRow(''); selectObject(undefined);
        search(false); ask(undefined); show('failure');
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
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !review && !busy) {
        e.preventDefault();
        search(open=>!open);
      }
    };
    window.addEventListener('keydown',listener);
    return () => window.removeEventListener('keydown',listener);
  }, [review, busy]);

  const rooms = (page?.navigation ?? []).filter(a => !['account','tools'].includes(a.key));
  const navItems = signed ? rooms.map(item => item.key === 'edge' ? nav('edge','Controller') : item) : [welcome];
  const utilities = [services, editor, study, guide];
  const footer = [tools, account];
  const sidebar = [...navItems,...utilities,...footer];
  const currentSection = accountPages.has(screen) ? 'account' : screen;
  const shortcuts = (items: Action[]) => items.map(a => <button className="nav-item" title={a.label}
    aria-label={a.label} key={a.key} aria-current={currentSection === a.key ? 'page' : undefined} onClick={() => act(a)}>
    {icon(a.key,18)}<span>{a.label}</span>
  </button>);

  let content: ReactNode = <div className="empty-state"><img width="48" src="mark.svg" alt="LumenSight"/>
    {error ? <button onClick={() => act(nav('start','Start'))}>Try again</button> : 'Opening studio…'}</div>;
  if (screen === 'services') content = <Services home={home} owner={owner} act={act} desk={serviceDesk}/>;
  else if (screen === 'tools' && state) content = <ApplicationPanel version={state.version} settings={settings} act={act}/>;
  else if (page && screen === 'welcome' && !signed) content = <Welcome page={page} act={act}/>;
  else if (page && snapshot && screen === 'live') content = <LiveStatus key={home} page={page} snapshot={snapshot}
    connection={connection} act={act}/>;
  else if (snapshot && screen === 'overview') content = <Room key={home} selection={selection} snapshot={snapshot} connection={connection}
    localPause={localPause} act={act} initialElevation={settings.state.value.elevation} saveElevation={elevation => settings.change({elevation})}/>;
  else if (page) content = <Workspace key={screen + '/' + rowId} focused={rowId} showAll={() => focusRow('')} page={page} screen={screen} act={act} snapshot={snapshot}/>;
  return <div className={collapsed ? 'shell condensed' : 'shell'}>
    <header>
      <div className="logo"><img src="mark.svg" alt="" width="32" height="32"/>LumenSight</div>
      <button className="icon sidebar-button" aria-label="Toggle sidebar" aria-pressed={collapsed} onClick={() => settings.change({collapsedSidebar:!collapsed})}><PanelLeft size={16}/></button>
      <button className="context" onClick={() => act(signed ? nav('homes','Properties') : account)}>
        <House size={16}/><span>{page?.homeName || (signed ? 'Properties' : 'This workspace')}</span><ChevronsUpDown size={14}/>
      </button>
      <div className="spacer"/>
      <button className="jump" aria-label="Search commands" disabled={busy} onClick={() => search(true)}>
        <Search size={15}/><span>Go to…</span><kbd>{navigator.platform.includes('Mac') ? <Command size={11}/> : 'Ctrl'} K</kbd>
      </button>
      {snapshot ? <div className="connection" title={`Event stream · ${connection}`}>
        <span className={snapshot.edge.state === 'online' && connection === 'live' ? 'dot online' : 'dot'}/>
        {connection === 'live' ? snapshot.edge.state : connection} <span className="pill">{localPause !== null ? 'Local Shadow' : snapshot.home.appliedLifecycle ?? 'Unconfirmed'}</span>
      </div> : <div className="connection"><LockKeyhole size={14}/> {signed ? 'Signed in' : 'Local workspace'}</div>}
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
      {content}
    </div>
    {screen !== 'tools' && !review && <StudioNotice settings={settings.state} snapshot={snapshot} connection={connection}/>}
    {review && <ReviewForm review={review} owner={owner} error={error} busy={busy}
      close={() => {if (!busy) {ask(undefined); fail('');}}} submit={fields => void run(review.action,fields)}/>}
    {palette && <CommandMenu key={home} items={sidebar} page={page} snapshot={snapshot} go={navigate} close={() => search(false)}/>}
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
