import {useEffect, useRef, useState} from 'react';
import {
  Activity, ArrowDownToLine, ArrowUpRight, Bell, BookOpen, Bug, Check, CheckCircle2, ChevronRight,
  Download, FolderCheck, Layers3, Lightbulb, Map, Moon, PanelLeft, RefreshCw, RotateCcw,
  Settings2, Sun, Upload, X,
} from 'lucide-react';
import {channelName, defaults, deviceNotice, updatePrompt, type Preferences} from '../../shared/preferences';
import {feedbackDraft, runningChannel, runningNotes} from '../../shared/releases';
import type {
  Action, HomeLiveConnectionState, RuntimeSnapshot, SettingsAction, SettingsState, SupportLink,
} from './contracts';
import {message} from './forms';
import {focusSetting, SettingFinder} from './setting-finder';
import {
  activityLabels, activityLimit, activityNote, cancelledUpdate, recordActivity, type UpdateActivity,
} from './application-updates';
import './application-activity.css';

const initialSettings: SettingsState = {
  value: defaults, askForUpdates: false, automaticDownloads: false, ready: false, phase: 'idle', progress: 0,
  warning: '', checkedAt: null, info: null, status: '', notification: '', failure: false,
};

export function useSettings() {
  const [state, update] = useState<SettingsState>();
  const [activity, setActivity] = useState<UpdateActivity>({entries:[]});
  const [problem, report] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const stop = window.lumen.watchSettings(next => {
      update(next);
      const at = Date.now();
      setActivity(previous => recordActivity(previous, next, at));
    });
    void window.lumen.settings('read').then(initial => update(current => current ?? initial), error => report(message(error)));
    return stop;
  }, []);
  async function perform(action: SettingsAction, value?: Partial<Preferences>) {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    report('');
    // The settings stream publishes every change in order. A request can reply
    // with its starting phase after the stream has already reported completion.
    try { await window.lumen.settings(action, value); }
    catch (error) { report(message(error)); }
    finally { pending.current = false; setSaving(false); }
  }
  async function support(kind: SupportLink) {
    report('');
    try { await window.lumen.support(kind); } catch (error) { report(message(error)); }
  }
  const change = (value: Partial<Preferences>) => void perform('change', value);
  const clearActivity = () => setActivity(previous => ({...previous, entries:[]}));
  return {state: state ?? initialSettings, loaded: !!state, problem, saving, perform, support, change,
    activity: activity.entries, clearActivity};
}

export function UpdateBanner({settings, busy, review}: {
  settings: ReturnType<typeof useSettings>; busy: boolean; review: () => void;
}) {
  const {state, saving, change, perform} = settings;
  if (state.askForUpdates) return <section className="update-banner" aria-label="Automatic update checks">
    <RefreshCw size={18}/>
    <div className="grow"><strong>{updatePrompt.title}</strong><small>{updatePrompt.detail}</small></div>
    <div className="row">
      <button className="ghost" disabled={saving} onClick={() => change({automaticChecks: false})}>No thanks</button>
      <button className="primary" disabled={saving} onClick={() => change({automaticChecks: true})}>Enable checks</button>
    </div>
  </section>;
  if (state.outcome) return <section className="update-banner" aria-label="Update result">
    <RefreshCw size={18}/>
    <strong className="grow" role="status">{state.outcome}</strong>
    <button className="icon" aria-label="Dismiss result" disabled={saving}
      onClick={() => void perform('dismissOutcome')}><X size={16}/></button>
  </section>;
  if (!state.notification) return null;
  const dismiss = () => void perform('dismiss');
  return <section className="update-banner" aria-label="Software update">
    <Download size={18}/>
    <strong className="grow" role="status">{state.notification}</strong>
    <div className="row">
      <button className="primary" disabled={busy || saving} onClick={() => { dismiss(); review(); }}>View update</button>
      <button className="icon" aria-label="Dismiss update" disabled={saving} onClick={dismiss}><X size={16}/></button>
    </div>
  </section>;
}

export function StudioNotice({settings, snapshot, connection}: {
  settings: SettingsState; snapshot: RuntimeSnapshot | undefined; connection: HomeLiveConnectionState;
}) {
  const [notice, set] = useState('');
  const home = snapshot?.homeId;
  const online = connection === 'live' && snapshot?.edge.state === 'online';
  const applied = snapshot?.home.appliedLifecycle;
  const rejected = snapshot?.home.lifecycleStatus === 'rejected';
  const prior = useRef({home, online, applied, rejected});
  useEffect(() => {
    const next = {home, online, applied, rejected};
    set(deviceNotice(prior.current, next, settings.value));
    prior.current = next;
  }, [home, online, applied, rejected, settings.value.connectionNotifications, settings.value.automationNotifications]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => set(''), 7000);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!notice) return null;
  return <div className="studio-notice" role="status">
    <Bell size={15}/><span>{notice}</span>
    <button className="icon" aria-label="Dismiss notification" onClick={() => set('')}><X size={15}/></button>
  </div>;
}

function ReleaseNotes({version, notes, running = false}: {version: string; notes: string; running?: boolean}) {
  return <details className="release-notes" data-setting={running ? 'What’s new in this version' : undefined}
    data-terms="release notes changes running build">
    <summary><ChevronRight size={15}/>What’s new in v{version}</summary>
    <div tabIndex={0}>{notes}</div>
  </details>;
}

const activityTime = new Intl.DateTimeFormat(undefined, {
  month:'short', day:'numeric', hour:'numeric', minute:'2-digit', second:'2-digit',
});

function UpdateHistory({entries, useInTemplate, clear}: {
  entries: UpdateActivity['entries']; useInTemplate: () => void; clear: () => void;
}) {
  return <details className="update-activity" data-setting="Update activity"
    data-terms="recent history log checks downloads troubleshoot failures cancelled support">
    <summary><ChevronRight size={15}/>Update activity<small>{entries.length ? entries.length + ' recent' : 'This session'}</small></summary>
    <small>Up to {activityLimit} recent checks and installer downloads, kept only in this window.</small>
    {entries.length ? <>
      <ol aria-label="Recent update activity">
        {entries.map(({at, result, channel, version}, index) => <li key={index}>
          <div>
            <strong className={result === 'blocked' || result.endsWith('Failed') ? 'amber' : undefined}>
              {activityLabels[result]}
            </strong>
            <small>{channelName(channel)}{version && ' v' + version}</small>
          </div>
          <time dateTime={new Date(at).toISOString()}>{activityTime.format(at)}</time>
        </li>)}
      </ol>
      <div className="row wrap spread">
        <button aria-controls="owner-support" onClick={useInTemplate}>Use in support template<ChevronRight size={14}/></button>
        <button className="plain" onClick={event => {
          event.currentTarget.closest('details')?.querySelector('summary')?.focus({preventScroll:true});
          clear();
        }}>Clear activity</button>
      </div>
    </> : <small role="status">No recent activity to show.</small>}
  </details>;
}

function Toggle({title, detail, terms, checked, disabled, onChange}: {
  title: string; detail: string; terms: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void;
}) {
  return <label className="preference-row" data-setting={title} data-terms={terms} tabIndex={-1}>
    <span>{title}<small>{detail}</small></span>
    <input type="checkbox" role="switch" aria-label={title} checked={checked} disabled={disabled}
      onChange={e => onChange(e.currentTarget.checked)}/>
  </label>;
}

function preferenceChoices({value, automaticDownloads, askForUpdates}: SettingsState) {
  const onOff = (on: boolean) => on ? 'On' : 'Off';
  const room = (elevation: boolean) => elevation ? 'Elevation' : 'Plan';
  function choice(title: string, current: string | null, standard: string, restore?: Partial<Preferences>, label = title) {
    return {title, label, current: current ?? 'Not chosen', standard, restore, changed: current !== null && current !== standard};
  }
  function toggle(key: 'updateNotifications' | 'connectionNotifications' | 'automationNotifications' | 'collapsedSidebar',
    title: string, label = title) {
    return choice(title, onOff(value[key]), onOff(defaults[key]), {[key]: defaults[key]}, label);
  }
  // Update permissions are reviewed at their own switches. Disabling checks also revokes downloads.
  return {
    channel: choice('Release channel', channelName(value.channel), channelName(defaults.channel), {channel: defaults.channel}),
    checks: choice('Automatic checks', askForUpdates ? null : onOff(value.automaticChecks), onOff(defaults.automaticChecks)),
    downloads: choice('Automatic downloads', onOff(automaticDownloads), 'Off'),
    updates: toggle('updateNotifications', 'Software updates', 'Update alerts'),
    connection: toggle('connectionNotifications', 'Connection changes', 'Connection alerts'),
    automation: toggle('automationNotifications', 'Automation', 'Automation alerts'),
    sidebar: toggle('collapsedSidebar', 'Compact sidebar'),
    view: choice('Room view', room(value.elevation), room(defaults.elevation), {elevation: defaults.elevation}),
  };
}

function PreferenceComparison({choices, settings}: {
  choices: ReturnType<typeof preferenceChoices>; settings: ReturnType<typeof useSettings>;
}) {
  const {state: {askForUpdates, phase}, saving, change} = settings;
  const rows = Object.values(choices);
  const count = rows.filter(row => row.changed).length;
  return <details className="preference-comparison" data-setting="Compare with defaults"
    data-terms="review changed settings custom choices preferences undo">
    <summary><ChevronRight size={16}/>Compare with defaults
      <small role="status">{count || askForUpdates ? count + ' changed' : 'All match'}{askForUpdates && ' · 1 unanswered'}</small>
    </summary>
    <table aria-label="Preference comparison">
      <thead><tr><th scope="col">Preference</th><th scope="col">Current</th>
        <th scope="col">Default</th><th scope="col">Action</th></tr></thead>
      <tbody>{rows.map(({title, label, current, standard, changed, restore}) => <tr key={title} tabIndex={-1}>
        <th scope="row">{label}</th>
        <td className={changed ? 'mint' : undefined}>{current}</td>
        <td>{standard}</td>
        <td>{current !== standard && (restore ?
          <button className="plain" aria-label={'Restore ' + label + ' to ' + standard}
            disabled={saving || phase === 'installing' || (phase !== 'idle' && restore.channel !== undefined)}
            onClick={event => {
              // The action disappears once saved. Keep keyboard navigation on this row.
              event.currentTarget.closest('tr')?.focus({preventScroll: true});
              change(restore);
            }}><RotateCcw size={13}/>Restore</button> :
          <button className="plain" aria-label={'Review ' + label} onClick={event => {
            const page = event.currentTarget.closest('.settings-page');
            const target = page?.querySelector<HTMLElement>('[data-setting="' + title + '"]');
            if (target) focusSetting(target);
          }}>Review<ChevronRight size={13}/></button>)}</td>
      </tr>)}</tbody>
    </table>
  </details>;
}

export function ApplicationPanel({version, settings, act}: {
  version: string; settings: ReturnType<typeof useSettings>; act: (action: Action) => void;
}) {
  const {state, perform, support, change, problem, saving, activity, clearActivity} = settings;
  const template = useRef<HTMLDetailsElement>(null);
  const [note, setNote] = useState('');
  const {value, info, phase, checkedAt} = state;
  const channel = runningChannel(version);
  const busy = saving || phase !== 'idle';
  const lockSettings = saving || phase === 'installing' || phase === 'restarting';
  const offered = info?.state === 'available';
  const downloading = phase === 'installing' || phase === 'downloading';
  const pending = value.channel !== channel;
  const choices = preferenceChoices(state);
  const canCompare = settings.loaded && !state.warning;
  return <section className="content settings-page">
    <div className="row spread wrap">
      <div><span className="eyebrow">This device</span><h1>Application</h1></div>
      <SettingFinder choices={canCompare ? Object.values(choices) : []}/>
      <button className="ghost" data-setting="Operator guide" data-terms="manual instructions help"
        onClick={() => act({key:'guide', label:'Operator guide'})}><BookOpen size={16}/> Operator guide</button>
    </div>
    {(problem || state.warning) && <div className="error" role="alert">{problem || state.warning}</div>}
    {canCompare && <PreferenceComparison choices={choices} settings={settings}/>}
    <div className="settings-grid">
      <div className="settings-column">
        <section className="card release-panel">
          <div className={channel === 'nightly' ? 'build-art preview' : 'build-art'}>
            <div className="build-emblem"><img src="mark.svg" width="46" height="46" alt=""/></div>
            <div className="grow"><h2>LumenSight</h2>
              <small>Running {channelName(channel)} · v{version}</small></div>
          </div>
          <div className="release-content">
            <ReleaseNotes version={version} notes={runningNotes} running/>
            <h3>{choices.channel.title}</h3>
            <div className="segmented channel-choice" role="group" aria-label={choices.channel.title}
              data-setting={choices.channel.title} data-terms="stable nightly preview switch" tabIndex={-1}>
              {(['stable','nightly'] as const).map(key => <button key={key} disabled={lockSettings}
                aria-pressed={value.channel === key} onClick={() => change({channel:key})}>
                {key === 'stable' ? <Sun size={16}/> : <Moon size={16}/>}{channelName(key)}
                {value.channel === key && <Check size={14}/>}</button>)}
            </div>
            <small>{value.channel === 'stable' ? 'Recommended for everyday lighting.' :
              'Preview changes in a separate profile. Use a test property in Shadow.'}</small>
            {pending && <div className="switch-note">Switch pending · Update and restart to use {channelName(value.channel)}.</div>}
            <div className="version-state" aria-live="polite">
              {phase === 'checking' ? 'Checking GitHub Releases…' :
                phase === 'verifying' ? 'Verifying the package…' :
                downloading ? <><progress value={state.progress} max={100} aria-label="Update progress"/>
                  {state.progress < 100 ? (phase === 'installing' ? 'Recovery package · ' : 'Downloading · ') + state.progress + '%' :
                    phase === 'installing' ? 'Checking recovery package…' : 'Verifying installer…'}</> :
                info?.state === 'blocked' ? <div className="error">v{info.version} · {info.blockedReason}</div> :
                (state.failure || state.status === cancelledUpdate) && info && !state.ready ?
                  <span className="amber">Last known release · {channelName(info.channel)} v{info.version}</span> :
                offered ? <strong className="mint">{state.ready ? 'Ready' : 'Available'} · v{info.version} · {Math.ceil(info.bytes / 1048576)} MB</strong> :
                info ? <span className="row mint"><CheckCircle2 size={15}/>{info.state === 'current'
                  ? 'You’re up to date.' : 'You’re ahead of the latest release.'}</span> :
                !state.status && 'Check for the newest ' + channelName(value.channel) + ' build.'}
              {state.status && <div className={state.failure ? 'error' : 'update-status'}>{state.status}</div>}
              {checkedAt !== null && <small>Last successful check · {new Date(checkedAt).toLocaleString()}</small>}
            </div>
            {info && info.version !== version && <ReleaseNotes key={info.version} version={info.version} notes={info.notes}/>}
            <div className="row wrap">
              {phase === 'restarting' ? null : phase !== 'idle' ? <button disabled={saving} onClick={() => void perform('cancel')}>Cancel update</button> : <>
                {offered && (state.ready ? <>
                  <button className="primary" disabled={busy} onClick={() => void perform('restart')}>
                    <RefreshCw size={16}/> Update and Restart</button>
                  <button disabled={busy} onClick={() => void perform('later')}>Later</button>
                </> : <button className="primary" disabled={busy} onClick={() => void perform('download')}>
                  <Download size={16}/> Download installer</button>)}
                <button className={offered ? 'ghost' : 'primary'} disabled={busy} onClick={() => void perform('check')}
                  data-setting="Check for updates" data-terms="github releases installer download install files">
                  <RefreshCw size={15}/> Check for updates</button>
                <button className="plain" onClick={() => void support('releases')}>Releases <ArrowUpRight size={14}/></button>
              </>}
            </div>
            {offered && <small>Studio verifies the update and a recovery package before closing. Your system may ask for permission.
              You choose when to restart.</small>}
            <UpdateHistory entries={activity} clear={() => { clearActivity(); setNote(''); }} useInTemplate={() => {
              // Keep the reviewed text stable if another check finishes while the user copies it.
              setNote(activityNote(activity));
              if (template.current) focusSetting(template.current);
            }}/>
            <Toggle title={choices.checks.title} terms="updates github daily manual"
              detail={'Contact GitHub on launch and once a day while open.' +
                (state.automaticDownloads ? ' Turning off checks also turns off automatic downloads.' : '')}
              checked={value.automaticChecks} disabled={lockSettings} onChange={automaticChecks => change({automaticChecks})}/>
            {state.askForUpdates && <div className="row wrap spread approval-reminder">
              <small>You haven’t chosen whether to check automatically.</small>
              <button disabled={lockSettings} onClick={() => change({automaticChecks: false})}>Keep checks manual</button>
            </div>}
            <Toggle title={choices.downloads.title} terms="updates installer background" detail={value.automaticChecks
              ? 'Save verified updates in the background. You choose when to restart.'
              : 'Enable automatic checks first. Downloads are off.'}
              checked={state.automaticDownloads} disabled={lockSettings || !value.automaticChecks}
              onChange={allowed => void perform(allowed ? 'allowDownloads' : 'stopDownloads')}/>
            <details className="release-notes" data-setting="Offline and portable options"
              data-terms="verify local release archive installer checksum">
              <summary><ChevronRight size={15}/>Offline and portable options</summary>
              <button className="plain" disabled={busy} onClick={() => void perform('verify')}>
                <FolderCheck size={16}/> Verify a local release</button>
              <small>Keep the installer or archive, build.json and SHA256SUMS together.</small>
            </details>
          </div>
        </section>
        <section className="card settings-card">
          <h2><Settings2 size={18}/> Preferences</h2>
          <p>Exports omit accounts, service credentials, property data and download permission. Import keeps this computer’s choices for automatic checks and downloads.</p>
          <div className="row wrap">
            <button disabled={busy} data-setting="Export preferences" data-terms="backup save settings file"
              onClick={() => void perform('export')}><ArrowDownToLine size={15}/>Export</button>
            <button disabled={busy} data-setting="Import preferences" data-terms="restore settings file"
              onClick={() => void perform('import')}><Upload size={15}/>Import</button>
            <button className="plain" disabled={busy} data-setting="Restore defaults" data-terms="reset preferences settings layout"
              onClick={() => void perform('reset')}><RotateCcw size={15}/>Restore defaults</button>
          </div>
        </section>
      </div>
      <div className="settings-column">
        <section className="card settings-card">
          <h2><Bell size={18}/> In-app notifications</h2>
          <Toggle title={choices.updates.title} terms="notifications alerts mute release" detail="A new build is available after an automatic check."
            checked={value.updateNotifications} disabled={lockSettings} onChange={updateNotifications => change({updateNotifications})}/>
          <Toggle title={choices.connection.title} terms="notifications alerts mute live offline" detail="Live updates stop or resume."
            checked={value.connectionNotifications} disabled={lockSettings} onChange={connectionNotifications => change({connectionNotifications})}/>
          <Toggle title={choices.automation.title} terms="notifications alerts mute controller mode" detail="The controller applies or rejects a mode change."
            checked={value.automationNotifications} disabled={lockSettings} onChange={automationNotifications => change({automationNotifications})}/>
          <small>Device state, action confirmations and errors always remain visible.</small>
        </section>
        <section className="card settings-card">
          <h2><PanelLeft size={18}/> Workspace</h2>
          <Toggle title={choices.sidebar.title} terms="workspace layout navigation icons collapse" detail="Show navigation icons only."
            checked={value.collapsedSidebar} disabled={lockSettings} onChange={collapsedSidebar => change({collapsedSidebar})}/>
          <div className="row spread wrap" data-setting={choices.view.title} data-terms="workspace plan elevation layout" tabIndex={-1}><h3>{choices.view.title}</h3>
            <div className="segmented">
              <button aria-pressed={!value.elevation} disabled={lockSettings} onClick={() => change({elevation:false})}><Map size={14}/>Plan</button>
              <button aria-pressed={value.elevation} disabled={lockSettings} onClick={() => change({elevation:true})}><Layers3 size={14}/>Elevation</button>
            </div>
          </div>
        </section>
        <section className="card settings-card support-card">
          <h2><Lightbulb size={18}/> Help & feedback</h2>
          <button className="plain" data-setting="Installation diagnostics" data-terms="doctor help troubleshoot support"
            onClick={() => act({key:'doctor',label:'Installation diagnostics'})}>
            <Activity size={16}/> Installation diagnostics</button>
          <div className="row wrap">
            <button data-setting="Report a bug" data-terms="github feedback issue help"
              onClick={() => void support('bug')}><Bug size={15}/> Report a bug <ArrowUpRight size={14}/></button>
            <button data-setting="Suggest an improvement" data-terms="github feedback idea"
              onClick={() => void support('idea')}>Suggest an improvement <ArrowUpRight size={14}/></button>
          </div>
          <small>Review the draft on GitHub before sending. Only your version and platform are included. Repository access is required.</small>
          <details ref={template} id="owner-support" className="support-template" data-setting="Get help from your Owner"
            data-terms="support template message copy">
            <summary>Get help from your Owner</summary>
            <small id="support-steps">Select the template and press {navigator.platform.includes('Mac') ? '⌘C' : 'Ctrl+C'} to copy it
              into a message to your Owner. Nothing is sent automatically.</small>
            {note && <small role="status">Includes update results, channels and versions. Times, paths and error text are left out.</small>}
            <div className="row wrap spread">
              <button aria-controls="support-draft" onClick={() => {
                const field = template.current?.querySelector('textarea');
                field?.focus();
                field?.select();
              }}>Select template</button>
              {note && <button className="plain" onClick={() => {
                template.current?.querySelector('summary')?.focus({preventScroll:true});
                setNote('');
              }}>Remove update activity</button>}
            </div>
            <textarea id="support-draft" aria-describedby="support-steps" aria-label="Support template"
              rows={note ? 10 : 7} readOnly onFocus={e => e.currentTarget.select()}
              value={(note ? note + '\n\n' : '') + feedbackDraft('support', version, 'Desktop')}/>
          </details>
          <button className="plain" data-setting="Get local guide link" onClick={() => act({key:'guide-local',label:'Get local link'})}>Get local link</button>
          <button className="plain" data-setting="Stop local guide" onClick={() => act({key:'guide-stop',label:'Stop guide'})}>Stop local guide</button>
        </section>
      </div>
    </div>
  </section>;
}
