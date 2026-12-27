import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {Camera, Check, Crosshair, EyeOff, Eye, Search, Trash2, X} from 'lucide-react';
import {reviewCalibration} from '../../shared/calibration-input';
import {matchWords} from '../../shared/live-status';
import type {Action, Input} from './contracts';

export function message(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
    : 'Could not finish the request. Please try again.';
}

export function FilterInput({label, placeholder, value, change}: {
  label: string; placeholder: string; value: string; change: (query: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <div className="search list-filter">
    <Search size={16}/>
    <input ref={input} type="search" value={value} onChange={e => change(e.currentTarget.value)} aria-label={label}
      placeholder={placeholder} autoComplete="off" spellCheck={false} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        // Searching in an assignment dialog must never submit the changes.
        if (e.key === 'Enter') e.preventDefault();
        if (e.key === 'Escape' && value) { e.preventDefault(); change(''); }
      }}/>
    {value ? <button className="icon" type="button" aria-label="Clear search" onClick={() => {
      change(''); input.current?.focus();
    }}><X size={15}/></button> : <kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} F</kbd>}
  </div>;
}

export function Dialog({close, title, children, wide = false}: {
  close: () => void; title: string; children: ReactNode; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} aria-label={title} className={wide ? 'wide' : ''}
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="dialog-title"><h2>{title}</h2>
      <button type="button" className="icon" aria-label="Close dialog" onClick={close}><X size={19}/></button>
    </div>
    {children}
  </dialog>;
}

function Field({input}: {input: Input}) {
  const [visible, reveal] = useState(false);
  const props = {name: input.key, required: !input.optional, defaultValue: input.initial ?? ''};
  if (input.kind === 'toggle') return <label className="toggle">
    <input name={input.key} type="checkbox" value="Yes" defaultChecked={input.initial === 'Yes'}/>{input.label}
  </label>;
  if (input.kind === 'choice') return <label>{input.label}
    <select {...props}>{input.choices?.map(choice => <option key={choice}>{choice}</option>)}</select></label>;
  if (input.kind === 'multiline') return <label>{input.label}<textarea {...props} rows={7}/></label>;
  return <label>{input.label}
    <div className="entry">
      <input {...props} type={input.kind === 'secret' && !visible ? 'password' : input.key === 'email' ? 'email' : 'text'}
        autoComplete="off" spellCheck={false} maxLength={8192}/>
      {input.kind === 'secret' && <button type="button" className="icon"
        aria-label={visible ? 'Hide value' : 'Reveal value'} onClick={() => reveal(!visible)}>
        {visible ? <EyeOff size={17}/> : <Eye size={17}/>}
      </button>}
    </div>
  </label>;
}

function Assignments({fields}: {fields: Input[]}) {
  const zones = useMemo(() => fields.filter(f => f.key.startsWith('zone/')), [fields]);
  const [selected, select] = useState(() => new Set(zones.filter(f => f.initial === 'Yes').map(f => f.key)));
  const [query, filter] = useState('');
  const [onlySelected, limit] = useState(false);
  const management = fields.find(f => f.key === 'managed');
  const [managed, manage] = useState(management?.initial === 'Yes');
  const matches = matchWords(query);
  const visible = zones.filter(f => (!onlySelected || selected.has(f.key)) && matches(f.label));
  const hidden = selected.size - visible.filter(f => selected.has(f.key)).length;
  const warning = !managed || selected.size ? '' : zones.length ? 'Select at least one zone or turn off management.'
    : 'No zones are published. Turn off management or publish a zone first.';
  return <>
    {zones.length > 0 && <>
      <FilterInput label="Filter zones" placeholder="Find a zone by name or ID" value={query} change={filter}/>
      <div className="row spread wrap">
        <small role="status">{selected.size} of {zones.length} selected{hidden > 0 && ` · ${hidden} hidden by filter`}</small>
        <button className="plain" type="button" aria-pressed={onlySelected}
          onClick={() => limit(!onlySelected)}>{onlySelected ? 'Show all zones' : 'Selected only'}</button>
      </div>
      <div className="zone-options" role="group" aria-label="Activation zones">
        {!visible.length && <small>No matching zones.</small>}
        {visible.map(zone => <label className="toggle" key={zone.key}>
          <input type="checkbox" checked={selected.has(zone.key)} onChange={event => {
            const next = new Set(selected);
            if (event.currentTarget.checked) next.add(zone.key);
            else next.delete(zone.key);
            select(next);
          }}/>{zone.label}
        </label>)}
      </div>
      {/* Filtering must preserve every checked zone in the original catalog order. */}
      {zones.map(zone => selected.has(zone.key) &&
        <input type="hidden" key={zone.key} name={zone.key} value="Yes"/>)}
    </>}
    {management && <label>{management.label}
      <select name={management.key} value={managed ? 'Yes' : 'No'} aria-invalid={!!warning}
        ref={element => { element?.setCustomValidity(warning); }} onChange={e => manage(e.currentTarget.value === 'Yes')}>
        {management.choices?.map(choice => <option key={choice}>{choice}</option>)}
      </select>
      {warning && <small className="amber" role="status">{warning}</small>}
    </label>}
  </>;
}

function Calibration({home, camera, owner, fields}: {home: string; camera: string; owner: boolean; fields: Input[]}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const entry = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [markers, edit] = useState('');
  const [floor, setFloor] = useState('');
  const [forward, setForward] = useState('');
  const {rows, pixels, floorKnown, ground, raised, problem, problemIndex} = useMemo(
    () => reviewCalibration(markers, floor, forward), [markers, floor, forward]);
  useEffect(() => { entry.current?.setCustomValidity(problem); }, [problem]);
  function correct(index: number) {
    const row = rows[index];
    if (!entry.current || row === undefined) return;
    // Textarea values normalize line endings. Preserve pasted leading whitespace.
    const start = markers.length - markers.trimStart().length +
      rows.slice(0, index).reduce((offset, line) => offset + line.length + 1, 0);
    entry.current.focus();
    entry.current.setSelectionRange(start, start + row.length);
  }
  async function fetchFrame() {
    setBusy(true);
    setStatus('Waiting for a local frame…');
    let bytes: Uint8Array | undefined;
    let rgba: Uint8ClampedArray | undefined;
    try {
      bytes = await window.lumen.frame(home, camera);
      const target = canvas.current?.getContext('2d');
      if (!target) return;
      if (bytes.byteLength !== 640 * 640 * 3) throw new Error('The local frame is incomplete.');
      const frame = target.createImageData(640, 640);
      rgba = frame.data;
      for (let i = 0, k = 0; i < bytes.length; i += 3, k += 4) {
        rgba[k] = bytes[i] ?? 0;
        rgba[k+1] = bytes[i+1] ?? 0;
        rgba[k+2] = bytes[i+2] ?? 0;
        rgba[k+3] = 255;
      }
      target.putImageData(frame, 0, 0);
      setReady(true);
      setStatus('Click a marker, then finish its row with the measured coordinates.');
    } catch (err) { setStatus((ready ? 'Showing the previous still. ' : '') + message(err)); }
    finally { bytes?.fill(0); rgba?.fill(0); setBusy(false); }
  }
  return <div className="alignment">
    {owner && <div className="alignment-image">
      <div className="sensor-frame">
        <canvas width="640" height="640" ref={canvas} aria-label="Local camera reference, 640 by 640 pixels"
          onClick={event => {
            if (!ready || busy || rows.length >= 256) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const x = Math.floor((event.clientX - rect.left) * 640 / rect.width);
            const y = Math.floor((event.clientY - rect.top) * 640 / rect.height);
            edit(rows.concat(`${x} ${y} `).join('\n'));
            entry.current?.focus();
          }}/>
        {!ready && <div className="empty-preview"><Camera size={26}/>Local still · 640 × 640</div>}
        <svg viewBox="0 0 640 640" aria-hidden="true">
          {pixels.map(({x, y, index}) => {
            const cx = Math.max(17, Math.min(623, x));
            const cy = Math.max(17, Math.min(623, y));
            const color = index === problemIndex ? '#ffbbab' : '#9ce3c9';
            return <g key={index}>
              {(x !== cx || y !== cy) && <line x1={x} y1={y} x2={cx} y2={cy} stroke={color} strokeWidth="3"/>}
              <circle cx={cx} cy={cy} r="15" fill={color} stroke="#122625" strokeWidth="2"/>
              <text x={cx} y={cy+5} fontSize={index < 99 ? 15 : 13} fontWeight="700" textAnchor="middle" fill="#122625">{index+1}</text>
            </g>;
          })}
        </svg>
      </div>
      <div className="row spread wrap">
        <button type="button" onClick={fetchFrame} disabled={busy}><Crosshair size={15}/> {ready ? 'New still' : 'Get local still'}</button>
        <button type="button" className="plain" disabled={!rows.length || rows.length > 256} onClick={() => edit(rows.slice(0,-1).join('\n'))}>
          <Trash2 size={14}/> Undo last marker
        </button>
      </div>
      <small role="status">{status || 'Only this window receives the still. Close to discard it.'}</small>
    </div>}
    <div className="marker-entry">
      <label htmlFor="marker-points">Image X Y · World X Z · Optional height Y</label>
      <textarea name="points" id="marker-points" ref={entry} value={markers} required spellCheck={false} rows={7}
        aria-describedby="marker-feedback" onChange={e => edit(e.currentTarget.value)}
        placeholder={'320 480 0.4 2.2\n215 140 1.0 2.0 1.65'}/>
      <small id="marker-feedback" role="status">
        {floorKnown && <>{ground} floor · {raised} raised<br/></>}
        {problem ? <span className="amber">{problem}</span> : raised === 0 ? 'Floor only. Eye height will remain uncalibrated.'
          : 'Marker rows complete. The controller will check the fit.'}
      </small>
      {problemIndex !== undefined && <button className="plain" type="button"
        onClick={() => correct(problemIndex)}>Edit marker {problemIndex + 1}</button>}
    </div>
    {fields.map(input => input.key === 'points' ? null : input.key === 'floor' || input.key === 'forward' ?
      <label key={input.key}>{input.label}
        <input name={input.key} required autoComplete="off" spellCheck={false} maxLength={8192}
          onChange={event => (input.key === 'floor' ? setFloor : setForward)(event.currentTarget.value)}/>
      </label> : <Field key={input.key} input={input}/>)}
  </div>;
}

export interface Review {
  action: Action;
  revision?: number | undefined;
  worldRevision?: number | undefined;
  home: string;
}

export function ReviewForm({review, owner, submit, close, error, busy}: {
  review: Review; owner: boolean; submit: (fields: Record<string, string>) => void; close: () => void; error: string; busy: boolean;
}) {
  const {action, revision, home} = review;
  const calibrating = action.key === 'calibrate';
  return <Dialog title={action.label} close={close} wide={calibrating && owner}>
    <form onSubmit={event => {
      event.preventDefault();
      const values: Record<string, string> = {};
      for (const [key,value] of new FormData(event.currentTarget)) if (typeof value === 'string') values[key] = value;
      if (revision !== undefined) values.reviewedRevision = String(revision);
      if (action.key === 'confirmReplacement') event.currentTarget.reset();
      submit(values);
    }}>
      <div className="fields">
        {action.confirm && <p>{action.confirm}</p>}
        {action.key === 'register' && <p>Use at least 12 characters for your password. Keep an authenticator nearby.</p>}
        {action.key === 'server' && <p>Enter your coordinator’s HTTPS address, including any path prefix. The private stack uses http://127.0.0.1:8787 on this computer.</p>}
        {action.key === 'setupEdge' && <p>Use host networking and a trusted HTTPS name. Next you’ll choose the RTMO-S model, certificate and key.</p>}
        {action.key === 'exportSnapshot' && <p>The file includes all readings, including those hidden by your filters.</p>}
        {calibrating && <p>For camera <strong>{action.target}</strong>, mark at least four floor points and three raised points for eye height.
          Use metres and the normalized 640 px image. Enter absolute world Y for height.</p>}
        {calibrating && action.target && action.fields ? <Calibration home={home} camera={action.target} owner={owner} fields={action.fields}/>
          : action.key === 'assign' && action.fields ? <Assignments fields={action.fields}/>
          : action.fields?.map(input => <Field key={input.key} input={input}/>)}
        {calibrating && <small>Reachable checks for a clear path in any direction. In view also requires a measured viewing direction.</small>}
        {action.key === 'pause'
          ? <small>Reviewing local configuration {action.target}</small>
          : revision !== undefined && <small>Reviewing configuration {revision}</small>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      <div className="dialog-end">
        <button type="button" className="ghost" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className={action.key === 'deleteAccount' ? 'danger' : 'primary'} disabled={busy}><Check size={16}/>{busy ? 'Working…' : action.label}</button>
      </div>
    </form>
  </Dialog>;
}
