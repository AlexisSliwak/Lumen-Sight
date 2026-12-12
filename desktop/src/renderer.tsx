import {useEffect, useRef, useState, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {
  Activity, ArrowRight, ArrowUpRight, BookOpen, Box, Building2, Camera, CheckCircle2,
  ChevronRight, ChevronsUpDown, CircleAlert, Cloud, Command, Cpu, Eye, Hammer, House, LayoutDashboard,
  Lightbulb, LockKeyhole, Map, PanelLeft, Plus, Radio, RefreshCw, Search, Server, Settings2, ShieldCheck,
  UserRound, Users, X, type LucideIcon,
} from 'lucide-react';
import type {Action, HomeLiveConnectionState, RuntimeSnapshot, StudioSnapshot, StudioState, WorkspacePage} from './contracts';
import {Atelier} from './atelier';
import {Dialog, message, ReviewForm, type Review} from './forms';
import {Room} from './room';
import {Services} from './services-panel';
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
  ['welcome', LayoutDashboard], ['start', House], ['homes', Building2], ['overview', Map], ['edge', Cpu],
  ['lights', Lightbulb], ['cameras', Camera], ['occupancy', Users], ['services', Server], ['account', UserRound],
  ['tools', Settings2], ['guide', BookOpen], ['editor', Box], ['study', Eye], ['model', Box], ['create', Plus],
  ['pair', Radio], ['doctor', Activity], ['check', RefreshCw], ['install', Hammer], ['phone', Radio],
]);
const pages = new Set(['overview','homes','lights','cameras','occupancy','edge','account','tools']);
const revisionActions = new Set(['active','shadow','classify','assign','on','off','auto','cloud-on','cloud-off','remove',
  'calibrate','pair','release','pause','restore']);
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
      className={primary && !i ? 'primary' : a.key === 'remove' || a.key === 'release' ? 'danger' : 'ghost'}>
      {icons.has(a.key) && icon(a.key,15)}{a.label}
    </button>)}
  </div>;
}

function Workspace({page, screen, act, snapshot}: {
  page: WorkspacePage; screen: string; act: Act; snapshot: RuntimeSnapshot | undefined;
}) {
  const [find, filter] = useState('');
  const query = find.trim().toLowerCase();
  const rows = (page.rows ?? []).filter(row => !query || (row.title + ' ' + row.detail).toLowerCase().includes(query));
  const owner = page.role === 'owner';
  const setup: Action = {key: 'setupEdge', label: 'Set up this computer', fields: [
    {key:'endpoint',label:'Local HTTPS address',initial:'https://127.0.0.1:7341'},
    {key:'code',label:'One-time edge code',kind:'secret', ...(screen === 'pair' && page.description ?
      {initial:page.description.split('\n')[0] ?? ''} : {})},
  ]};
  const accountPage = screen === 'account' && !page.signedIn;
  const empty = !rows.length && !query && ['homes','cameras','occupancy','lights'].includes(screen);
  const fallback = page.home ? nav('overview','Room') : page.signedIn ? nav('homes','Properties') : welcome;
  const detailPage = !pages.has(screen);
  const sensitive = ['register','pair','phone'].includes(screen);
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
    {(page.rows?.length ?? 0) > 4 && <label className="search"><Search size={16}/><input type="search"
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

function CommandMenu({items, close, act}: {items: Action[]; close: () => void; act: Act}) {
  const [query, update] = useState('');
  const [index, select] = useState(0);
  const matches = items.filter(item=>item.label.toLowerCase().includes(query.trim().toLowerCase()));
  return <Dialog title="Go to" close={close}>
    <div className="palette" onKeyDown={event => {
      if (!matches.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        select(value => (value+(event.key === 'ArrowDown' ? 1 : -1)+matches.length)%matches.length);
      }
    }}>
      <label className="search"><Search size={17}/><input type="search" aria-label="Find a command"
        placeholder="Search tools and views" value={query} onChange={e => {update(e.target.value); select(0);}}
        onKeyDown={e => {const a = matches[index]; if (a && e.key === 'Enter') {e.preventDefault();act(a);} }}/>
      </label>
      <div className="results">{matches.map((a,i) =>
        <button key={a.key} className={index === i ? 'current' : ''} onClick={() => act(a)}>{icon(a.key)}
          <span>{a.label}</span><ChevronRight size={14}/>
        </button>)}
        {!matches.length && <p>No matching views.</p>}
      </div>
    </div>
  </Dialog>;
}

function App() {
  const [state, set] = useState<StudioState>();
  const [screen, show] = useState('start');
  const [review, ask] = useState<Review>();
  const [palette, search] = useState(false);
  const [collapsed, collapse] = useState(false);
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

  function act(action: Action) {
    if (lock.current) return;
    fail(''); inform(''); search(false);
    if (action.fields?.length || action.confirm) {
      ask({action, home, worldRevision:snapshot?.worldRevision, revision: revisionActions.has(action.key) ?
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
    fail('');
    try {
      if (review && review.home !== home) throw new Error('The selected property changed. Reopen the action.');
      if (review?.revision !== undefined && snapshot && snapshot.configRevision !== review.revision) {
        throw new Error('Configuration changed while reviewing. Reopen this view before continuing.');
      }
      if (key === 'services') {show(key); return;}
      if (key === 'study' || key === 'editor' || key === 'guide' || key === 'railway') {
        await window.lumen.open(key);
        return;
      }
      if (key === 'pause') {
        // The existing event stream will reconcile the local receipt. A second
        // request to an unavailable coordinator must not undo this confirmation.
        const room = await window.lumen.pause(home, Number(target));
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
          inform(`World restored locally. Coordinator sync ${sync}.`);
        } else if (key === 'rebind') {
          await window.lumen.rebind(home);
          inform('Controller verified and reconnected.');
        } else {
          await window.lumen.setupEdge(home, fields.code ?? '', fields.endpoint ?? '');
          inform('Controller paired and bound to this computer.');
        }
        ask(undefined);
      }
      const request = async (name: string, scope: string, selected = '', input: Record<string,string> = {}) => {
        const result = await window.lumen.request({key:name, home:scope, target:selected, fields:input});
        current.current = result.page.home;
        setConnection(result.connection);
        if ('failed' in result.page) {
          if (localAction && name === 'overview' && result.page.home === scope) {
            inform(message => message + ' The coordinator could not refresh the overview.');
            return undefined;
          }
          if (result.page.home === scope && (review || (screen === 'overview' && result.snapshot))) {
            throw new Error(result.page.description || 'Could not finish the request.');
          }
          set(result); show('failure'); ask(undefined);
          return undefined;
        }
        if (name === 'tools') {
          return {...result, page:{...result.page, actions:[
            ...(result.page.actions ?? []).filter(item => !['check','install'].includes(item.key)),
            nav('check','Open GitHub Releases'),
          ]}};
        }
        return result;
      };
      const route = key === 'welcome' ? 'account' : localAction ? 'overview' : key;
      let result = await request(route, home, target, fields);
      if (!result) return;
      let next = key;
      if (key === 'login' || key === 'verify') {
        result = await request('homes', result.page.home);
        next = 'homes';
      } else if (backToRoom.has(key) || key === 'add') {
        ask(undefined);
        result = await request('overview', result.page.home);
        next = 'overview';
      } else if (key === 'select' || key === 'create' || localAction) next = 'overview';
      else if (key === 'start') next = result.page.signedIn ? 'homes' : 'welcome';
      else if (key === 'logout' || key === 'server') next = 'account';
      if (!result) return;
      set(result);
      show(next);
      ask(undefined);
      if (key === 'create') inform('New property created. No devices have been added.');
      if (key === 'model') inform('Opening the property in the model editor.');
      if (['on','off','auto'].includes(key)) inform('Control request accepted. Check the reported state for confirmation.');
      view.current?.scrollTo({top:0});
    } catch (err) { fail(message(err)); }
    finally { lock.current = false; working(false); }
  }

  useEffect(() => {
    const unsubscribe = window.lumen.watch(feed => {
      if (feed.home !== current.current) return;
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
  const shortcuts = (items: Action[]) => items.map(a => <button className="nav-item" title={a.label}
    aria-label={a.label} key={a.key} aria-current={screen === a.key ? 'page' : undefined} onClick={() => act(a)}>
    {icon(a.key,18)}<span>{a.label}</span>
  </button>);

  let content: ReactNode = <div className="empty-state"><img width="48" src="mark.svg" alt="LumenSight"/>
    {error ? <button onClick={() => act(nav('start','Start'))}>Try again</button> : 'Opening studio…'}</div>;
  if (screen === 'services') content = <Services home={home} owner={owner} act={act}/>;
  else if (page && screen === 'welcome' && !signed) content = <Welcome page={page} act={act}/>;
  else if (snapshot && screen === 'overview') content = <Room key={home} snapshot={snapshot} connection={connection} localPause={localPause} act={act}/>;
  else if (page) content = <Workspace key={screen} page={page} screen={screen} act={act} snapshot={snapshot}/>;
  return <div className={collapsed ? 'shell condensed' : 'shell'}>
    <header>
      <div className="logo"><img src="mark.svg" alt="" width="32" height="32"/>LumenSight</div>
      <button className="icon sidebar-button" aria-label="Toggle sidebar" onClick={() => collapse(!collapsed)}><PanelLeft size={16}/></button>
      <button className="context" onClick={() => act(signed ? nav('homes','Properties') : account)}>
        <House size={16}/><span>{page?.homeName || (signed ? 'Properties' : 'This workspace')}</span><ChevronsUpDown size={14}/>
      </button>
      <div className="spacer"/>
      <button className="jump" aria-label="Search commands" onClick={() => search(true)}>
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
    <div className="scroll" ref={view} aria-busy={busy}>
      {busy && <div role="progressbar" aria-label="Working" className="progress"/>}
      {localPause !== null && <div className="banner" role="status">
        <ShieldCheck className="mint" size={17}/>
        <span>Local controller confirmed Shadow at configuration {localPause}. Waiting for the coordinator to sync.</span>
      </div>}
      {!review && (error || notice) && <div className={error ? 'banner alert' : 'banner'} role={error ? 'alert' : 'status'}>
        {error ? <CircleAlert size={17}/> : <CheckCircle2 size={17}/>}
        <span>{error || notice}</span>
        <button className="icon" aria-label="Dismiss" onClick={() => {fail(''); inform('');}}><X size={16}/></button>
      </div>}
      {content}
    </div>
    {review && <ReviewForm review={review} owner={owner} error={error} busy={busy}
      close={() => {if (!busy) {ask(undefined); fail('');}}} submit={fields => void run(review.action,fields)}/>}
    {palette && <CommandMenu items={sidebar} act={act} close={() => search(false)}/>}
  </div>;
}

const root = document.getElementById('app');
if (root) createRoot(root).render(<App/>);
