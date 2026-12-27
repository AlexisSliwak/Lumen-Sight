import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {Camera, Check, ChevronRight, Crosshair, EyeOff, Eye, RotateCcw, Search, Trash2, X} from 'lucide-react';
import {reviewCalibration} from '../../shared/calibration-input';
import {matchWords} from '../../shared/live-status';
import {parseOccupancyCount} from '../../shared/occupancy';
import type {Action, Input, RuntimeSnapshot} from './contracts';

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

export function Dialog({close, cancel, title, children, wide = false}: {
  close: () => void; cancel?: (() => void) | undefined; title: string; children: ReactNode; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} aria-label={title} className={wide ? 'wide' : ''}
    onKeyDown={event => {
      // A repeated native close request may be non-cancelable. Handle nested Escape first.
      if (cancel && event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
        event.preventDefault();
        cancel();
      }
    }}
    onCancel={event => { event.preventDefault(); (cancel ?? close)(); }}>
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
  const original = useMemo(() => new Set(zones.filter(f => f.initial === 'Yes').map(f => f.key)), [zones]);
  const [selected, select] = useState(original);
  const [query, filter] = useState('');
  const [onlySelected, limit] = useState(false);
  const management = fields.find(f => f.key === 'managed');
  const [managed, manage] = useState(management?.initial === 'Yes');
  const matches = matchWords(query);
  const visible = zones.filter(f => (!onlySelected || selected.has(f.key)) && matches(f.label));
  const checked = visible.filter(f => selected.has(f.key)).length;
  const hidden = selected.size - checked;
  const allVisible = checked === visible.length;
  const added = zones.filter(f => selected.has(f.key) && !original.has(f.key));
  const removed = zones.filter(f => !selected.has(f.key) && original.has(f.key));
  const managementChanged = managed !== (management?.initial === 'Yes');
  const changes = added.length + removed.length + Number(managementChanged);
  const warning = !managed || selected.size ? '' : zones.length ? 'Select at least one zone or turn off management.'
    : 'No zones are published. Turn off management or publish a zone first.';
  function toggle(items: Input[], check: boolean) {
    const next = new Set(selected);
    for (const item of items) {
      if (check) next.add(item.key);
      else next.delete(item.key);
    }
    select(next);
  }
  return <>
    {zones.length > 0 && <>
      <FilterInput label="Filter zones" placeholder="Find a zone by name or ID" value={query} change={filter}/>
      <div className="row spread wrap">
        <small role="status">{selected.size} of {zones.length} selected{hidden > 0 && ` · ${hidden} hidden by filter`}</small>
        <button className="plain" type="button" aria-pressed={onlySelected}
          onClick={() => limit(!onlySelected)}>{onlySelected ? 'Show all zones' : 'Selected only'}</button>
        {query.trim() && visible.length > 1 && <button type="button" className="plain"
          onClick={() => toggle(visible, !allVisible)}>
          {allVisible ? 'Clear' : 'Select'} {visible.length} matches
        </button>}
      </div>
      <div className="zone-options" role="group" aria-label="Activation zones">
        {!visible.length && <small>No matching zones.</small>}
        {visible.map(zone => <label className="toggle" key={zone.key}>
          <input type="checkbox" checked={selected.has(zone.key)}
            onChange={event => toggle([zone], event.currentTarget.checked)}/>{zone.label}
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
    {!!changes && <div className="assignment-review">
      <details>
        <summary><ChevronRight size={15}/>{changes} {changes === 1 ? 'change' : 'changes'} to review</summary>
        {added.map(f => <small key={f.key}>Add · {f.label}</small>)}
        {removed.map(f => <small key={f.key} className="amber">Remove · {f.label}</small>)}
        {managementChanged && <small>{managed ? 'Enable' : 'Disable'} management</small>}
      </details>
      <button className="plain" type="button" onClick={() => {
        select(original); manage(management?.initial === 'Yes'); filter(''); limit(false);
      }}>Reset changes</button>
    </div>}
  </>;
}

type Pixel = {x: number; y: number};

function Calibration({home, camera, owner, fields, saving, picking, pick}: {
  home: string; camera: string; owner: boolean; fields: Input[]; saving: boolean;
  picking: Pixel | undefined; pick: (pixel: Pixel | undefined) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const entry = useRef<HTMLTextAreaElement>(null);
  const repick = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [markers, edit] = useState('');
  const [selected, select] = useState(0);
  const [undo, remember] = useState<{index: number; text: string}>();
  const [floor, setFloor] = useState('');
  const [forward, setForward] = useState('');
  const {rows, pixels, floorKnown, ground, raised, problem, problemIndex} = useMemo(
    () => reviewCalibration(markers, floor, forward), [markers, floor, forward]);
  const positions = useMemo(() => new Map(pixels.map(p => [p.index, p])), [pixels]);
  const active = Math.min(selected, rows.length - 1);
  const pixel = positions.get(active);
  // Draw the selected marker above overlaps and uncover the image while repositioning it.
  const plotted = pixel ? pixels.filter(point => point !== pixel).concat(picking ? [] : [pixel]) : pixels;
  const pair = /^(\s*)[^\s,]+(\s*,\s*|\s+)[^\s,]+/u.exec(rows[active] ?? '');
  useEffect(() => { entry.current?.setCustomValidity(problem); }, [problem]);
  useEffect(() => {
    const input = entry.current;
    if (!input) return;
    const followCaret = () => {
      if (input.readOnly || document.activeElement !== input) return;
      select(input.value.slice(0, input.selectionStart).trimStart().split('\n', 256).length - 1);
    };
    input.addEventListener('selectionchange', followCaret);
    return () => input.removeEventListener('selectionchange', followCaret);
  }, []);
  function rowStart(index: number) {
    // The shared parser trims the whole list. Keep pasted indentation and trailing blank lines intact.
    return markers.length - markers.trimStart().length +
      rows.slice(0, index).reduce((offset, line) => offset + line.length + 1, 0);
  }
  function correct(index: number) {
    const row = rows[index];
    if (!entry.current || row === undefined) return;
    const start = rowStart(index);
    select(index);
    entry.current.focus();
    entry.current.setSelectionRange(start, start + row.length);
  }
  function finish(position?: Pixel) {
    if (position && pair) {
      const [original, indent = '', separator = ' '] = pair;
      const start = rowStart(active);
      const next = indent + String(position.x) + separator + position.y;
      if (next !== original) {
        remember({index:active, text:markers});
        edit(markers.slice(0, start) + next + markers.slice(start + original.length));
      }
    }
    pick(undefined);
    repick.current?.focus();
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
      setStatus('Click to add a marker. Use Re-pick pixel to move one.');
    } catch (err) { setStatus((ready ? 'Showing the previous still. ' : '') + message(err)); }
    finally { bytes?.fill(0); rgba?.fill(0); setBusy(false); }
  }
  return <div className="alignment" onKeyDown={event => {
    if (picking && event.key === 'Escape') { event.preventDefault(); finish(); }
  }}>
    {owner && <div className="alignment-image">
      <div className={picking ? 'sensor-frame picking' : 'sensor-frame'}>
        <canvas width="640" height="640" ref={canvas} tabIndex={picking ? 0 : -1}
          role={picking ? 'button' : 'img'}
          aria-label={picking ? 'Re-pick pixel for marker ' + (active + 1) : 'Local camera reference, 640 by 640 pixels'}
          aria-describedby="pixel-instructions"
          onKeyDown={event => {
            if (!picking || event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
            const step = event.shiftKey ? 10 : 1;
            const {x, y} = picking;
            switch (event.key) {
              case 'ArrowLeft': pick({x:Math.max(0, x-step), y}); break;
              case 'ArrowRight': pick({x:Math.min(640, x+step), y}); break;
              case 'ArrowUp': pick({x, y:Math.max(0, y-step)}); break;
              case 'ArrowDown': pick({x, y:Math.min(640, y+step)}); break;
              case 'Enter': case ' ': finish(picking); break;
              default: return;
            }
            event.preventDefault();
          }}
          onClick={event => {
            if (!ready || busy || saving || (!picking && rows.length >= 256)) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const x = Math.floor((event.clientX - rect.left) * 640 / rect.width);
            const y = Math.floor((event.clientY - rect.top) * 640 / rect.height);
            if (x < 0 || y < 0 || x > 640 || y > 640) return;
            if (picking) return finish({x, y});
            remember(undefined);
            select(rows.length);
            edit(rows.concat(`${x} ${y} `).join('\n'));
            entry.current?.focus();
          }}/>
        {!ready && <div className="empty-preview"><Camera size={26}/>Local still · 640 × 640</div>}
        <svg viewBox="0 0 640 640" aria-hidden="true">
          {plotted.map(({x, y, index}) => {
            const cx = Math.max(17, Math.min(623, x));
            const cy = Math.max(17, Math.min(623, y));
            const color = index === problemIndex ? '#ffbbab' : index === active ? '#ffda9e' : '#9ce3c9';
            return <g key={index}>
              {(x !== cx || y !== cy) && <line x1={x} y1={y} x2={cx} y2={cy} stroke={color} strokeWidth="3"/>}
              <circle cx={cx} cy={cy} r="15" fill={color} stroke="#122625" strokeWidth="2"/>
              <text x={cx} y={cy+5} fontSize={index < 99 ? 15 : 13} fontWeight="700" textAnchor="middle" fill="#122625">{index+1}</text>
            </g>;
          })}
          {picking && <g transform={`translate(${picking.x} ${picking.y})`}>
            <path d="M-21 0h42M0 -21v42" stroke="#122625" strokeWidth="7"/>
            <path d="M-21 0h42M0 -21v42" stroke="#ffda9e" strokeWidth="3"/>
          </g>}
        </svg>
      </div>
      <div className="row spread wrap">
        <button type="button" onClick={fetchFrame} disabled={busy || saving || !!picking}><Crosshair size={15}/> {ready ? 'New still' : 'Get local still'}</button>
        {undo && <button type="button" className="plain" disabled={saving || !!picking}
          aria-label={'Undo pixel change for marker ' + (undo.index + 1)} onClick={() => {
            edit(undo.text); select(undo.index); remember(undefined);
          }}><RotateCcw size={14}/> Undo move</button>}
        <button type="button" className="plain" disabled={!rows.length || rows.length > 256 || saving || !!picking} onClick={() => {
          remember(undefined); edit(rows.slice(0,-1).join('\n'));
        }}>
          <Trash2 size={14}/> Undo last marker
        </button>
      </div>
      <small id="pixel-instructions" role="status">{picking
        ? `${picking.x}, ${picking.y} · Click or arrows · Shift ×10 · Enter sets · Esc cancels`
        : status || 'Only this window receives the still. Close to discard it.'}</small>
    </div>}
    <div className="marker-entry">
      <label htmlFor="marker-points">Image X Y · World X Z · Optional height Y</label>
      <textarea name="points" id="marker-points" ref={entry} value={markers} required spellCheck={false} rows={7}
        readOnly={saving || !!picking} aria-describedby="marker-feedback"
        onChange={e => { remember(undefined); edit(e.currentTarget.value); }}
        placeholder={'320 480 0.4 2.2\n215 140 1.0 2.0 1.65'}/>
      <small id="marker-feedback" role="status">
        {floorKnown && <>{ground} floor · {raised} raised<br/></>}
        {problem ? <span className="amber">{problem}</span> : raised === 0 ? 'Floor only. Eye height will remain uncalibrated.'
          : 'Marker rows complete. The controller will check the fit.'}
      </small>
      {problemIndex !== undefined && <button className="plain" type="button" disabled={saving || !!picking}
        onClick={() => correct(problemIndex)}>Edit marker {problemIndex + 1}</button>}
      {rows.length > 0 && rows.length <= 256 && <div className="row marker-tools">
        <select aria-label="Calibration marker" disabled={saving || !!picking} value={active} onChange={e => select(Number(e.currentTarget.value))}>
          {rows.map((_, i) => {
            const position = positions.get(i);
            return <option key={i} value={i}>Marker {i+1}{position && !picking && ` · ${position.x}, ${position.y}`}</option>;
          })}
        </select>
        <button className="plain" type="button" disabled={saving || !!picking} onClick={() => correct(active)}>Edit row</button>
        {owner && <button type="button" ref={repick} className="repick" disabled={!ready || busy || saving || !pair}
          onClick={() => {
            if (picking) return finish();
            pick({x:pixel?.x ?? 320, y:pixel?.y ?? 320});
            canvas.current?.focus();
          }}>{picking ? 'Cancel re-pick' : 'Re-pick pixel'}</button>}
      </div>}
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
  fixture?: RuntimeSnapshot['lights'][number] | undefined;
  home: string;
}

export function ReviewForm({review, owner, submit, close, error, busy}: {
  review: Review; owner: boolean; submit: (fields: Record<string, string>) => void; close: () => void; error: string; busy: boolean;
}) {
  const {action, revision, home, fixture} = review;
  const calibrating = action.key === 'calibrate';
  const [picking, pick] = useState<Pixel>();
  const correction = action.key === 'reconcile' ? action.fields?.find(field => field.key === 'count') : undefined;
  const [draft, setCount] = useState(correction?.initial ?? '');
  const count = correction ? parseOccupancyCount(draft) : undefined;
  const invalid = !!picking || (!!correction && count === undefined);
  return <Dialog title={action.label} close={close} cancel={picking ? () => pick(undefined) : undefined} wide={calibrating && owner}>
    <form onSubmit={event => {
      event.preventDefault();
      if (invalid) return;
      const values: Record<string, string> = {};
      for (const [key,value] of new FormData(event.currentTarget)) if (typeof value === 'string') values[key] = value;
      if (revision !== undefined) values.reviewedRevision = String(revision);
      if (action.key === 'confirmReplacement') event.currentTarget.reset();
      submit(values);
    }}>
      <div className="fields">
        {action.confirm && <p>{action.confirm}</p>}
        {fixture && <div className="control-review">
          <strong>{fixture.entityId}</strong>
          <small>Reviewed mode · {fixture.overrideMode.replaceAll('_', ' ')} · Reported {fixture.reportedState}</small>
          <small>{action.key === 'auto' ? 'Auto releases the override. Assigned zones can request light again.'
            : 'This override stays in place until you resume Auto.'}</small>
          {!fixture.managed && <small className="amber">This fixture is unmanaged. The controller will not operate it.</small>}
        </div>}
        {action.key === 'register' && <p>Use at least 12 characters for your password. Keep an authenticator nearby.</p>}
        {action.key === 'server' && <p>Enter your coordinator’s HTTPS address, including any path prefix. The private stack uses http://127.0.0.1:8787 on this computer.</p>}
        {action.key === 'setupEdge' && <p>Use host networking and a trusted HTTPS name. Next you’ll choose the RTMO-S model, certificate and key.</p>}
        {action.key === 'exportSnapshot' && <p>The file includes all readings, including those hidden by your filters.</p>}
        {calibrating && <p>For camera <strong>{action.target}</strong>, mark at least four floor points and three raised points for eye height.
          Use metres and the normalized 640 px image. Enter absolute world Y for height.</p>}
        {calibrating && action.target && action.fields ? <Calibration home={home} camera={action.target} owner={owner} fields={action.fields}
          saving={busy} picking={picking} pick={pick}/>
          : action.key === 'assign' && action.fields ? <fieldset className="assignment-fields" disabled={busy}>
            <Assignments fields={action.fields}/>
          </fieldset>
          : correction ? <div className="count-editor">
            <label htmlFor="section-count">{correction.label}</label>
            <div className="row">
              <button type="button" aria-label="Subtract one person" disabled={busy || !count}
                onClick={() => count && setCount(String(count - 1))}>−1</button>
              <input id="section-count" name="count" type="text" inputMode="numeric" value={draft}
                required readOnly={busy} autoComplete="off" spellCheck={false} aria-invalid={invalid}
                aria-describedby="count-feedback" onChange={event => setCount(event.currentTarget.value)}/>
              <button type="button" aria-label="Add one person" disabled={busy || count === undefined || count >= 10_000}
                onClick={() => count !== undefined && setCount(String(count + 1))}>+1</button>
              <button type="button" className="ghost" aria-label="Reset count" disabled={busy || draft === correction.initial}
                onClick={() => setCount(correction.initial ?? '')}>Reset</button>
            </div>
            <small id="count-feedback" role="status" className={invalid ? 'amber' : ''}>
              {invalid ? 'Enter a whole number from 0 to 10000.' : `Requested count · ${count}`}
            </small>
          </div>
          : action.fields?.map(input => <Field key={input.key} input={input}/>)}
        {calibrating && <small>Reachable checks for a clear path in any direction. In view also requires a measured viewing direction.</small>}
        {action.key === 'pause'
          ? <small>Reviewing local configuration {action.target}</small>
          : revision !== undefined && <small>Reviewing configuration {revision}</small>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      <div className="dialog-end">
        <button type="button" className="ghost" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className={action.key === 'deleteAccount' ? 'danger' : 'primary'} disabled={busy || invalid}>
          <Check size={16}/>{busy ? 'Working…' : action.submit ?? action.label}
        </button>
      </div>
    </form>
  </Dialog>;
}
