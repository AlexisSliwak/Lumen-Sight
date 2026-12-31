import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {Camera, Check, ChevronRight, Crosshair, EyeOff, Eye, RotateCcw, Search, Trash2, X} from 'lucide-react';
import {reviewCalibration} from '../../shared/calibration-input';
import {matchWords} from '../../shared/live-status';
import {returnChoices, returnDescription, returnLabels} from '../../shared/light-overrides';
import {parseOccupancyCount} from '../../shared/occupancy';
import type {Action, Input, RuntimeSnapshot} from './contracts';
import {
  changeMarker, classificationReview, coordinateFields, duplicateMarker, markerCoordinates, markerIssue, markerLine,
  markerStart, type Coordinates,
} from './commissioning';
import './commissioning.css';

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

function Field({input, disabled = false}: {input: Input; disabled?: boolean}) {
  const [visible, reveal] = useState(false);
  const props = {name: input.key, required: !input.optional, defaultValue: input.initial ?? '', disabled};
  if (input.kind === 'toggle') return <label className="toggle">
    <input name={input.key} type="checkbox" value="Yes" defaultChecked={input.initial === 'Yes'} disabled={disabled}/>{input.label}
  </label>;
  if (input.kind === 'choice') return <label>{input.label}
    <select {...props}>{input.choices?.map(choice => <option key={choice}>{choice}</option>)}</select></label>;
  if (input.kind === 'multiline') return <label>{input.label}<textarea {...props} rows={7}/></label>;
  return <label>{input.label}
    <div className="entry">
      <input {...props} type={input.kind === 'secret' && !visible ? 'password' : input.key === 'email' ? 'email' : 'text'}
        autoComplete="off" spellCheck={false} maxLength={8192}/>
      {input.kind === 'secret' && <button type="button" className="icon" disabled={disabled}
        aria-label={visible ? 'Hide value' : 'Reveal value'} onClick={() => reveal(!visible)}>
        {visible ? <EyeOff size={17}/> : <Eye size={17}/>}
      </button>}
    </div>
  </label>;
}

function Classification({fields, target, busy}: {fields: Input[]; target: string; busy: boolean}) {
  const [location, locate] = useState(fields.find(field => field.key === 'kind')?.initial ?? '');
  const [inference, allow] = useState(fields.find(field => field.key === 'blind')?.initial ?? '');
  const {invalid, detail} = classificationReview(location, inference);
  return <fieldset className="assignment-fields" disabled={busy}>
    <p>Fixture <strong>{target}</strong></p>
    {fields.map(field => {
      const kind = field.key === 'kind';
      return <label key={field.key}>{field.label}
        <select name={field.key} required value={kind ? location : inference} aria-describedby="classification-review"
          onChange={event => (kind ? locate : allow)(event.currentTarget.value)}
          aria-invalid={!kind && invalid} ref={element => { element?.setCustomValidity(!kind && invalid ? detail : ''); }}>
          {field.choices?.map(choice => <option key={choice} value={choice}>
            {choice === 'outdoor_property' ? 'Outdoor on this property' : choice === 'indoor' ? 'Indoor' : choice}
          </option>)}
        </select>
      </label>;
    })}
    <small id="classification-review" role="status" className={invalid ? 'amber' : ''}>{detail}</small>
  </fieldset>;
}

function Assignments({fields, busy}: {fields: Input[]; busy: boolean}) {
  const zones = useMemo(() => fields.filter(f => f.key.startsWith('zone/')), [fields]);
  const original = useMemo(() => new Set(zones.filter(f => f.initial === 'Yes').map(f => f.key)), [zones]);
  const [selected, select] = useState(original);
  const [query, filter] = useState('');
  const [onlySelected, limit] = useState(false);
  const management = fields.find(f => f.key === 'managed');
  const [managed, manage] = useState(management?.initial === 'Yes');
  const [reset, rememberReset] = useState<{selected: Set<string>; managed: boolean; query: string; onlySelected: boolean}>();
  const editor = useRef<HTMLFieldSetElement>(null);
  const summary = useRef<HTMLElement>(null);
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
  function zoneControls() {
    return Array.from(editor.current?.querySelectorAll<HTMLInputElement>('input[type=search],input[type=checkbox]') ?? []);
  }
  function toggle(items: Input[], check: boolean) {
    if (onlySelected && !check) {
      const controls = zoneControls();
      const index = controls.findIndex(input => input === document.activeElement);
      if (index > 0) (controls[index + 1] ?? controls[index - 1])?.focus();
    }
    rememberReset(undefined);
    const next = new Set(selected);
    for (const item of items) {
      if (check) next.add(item.key);
      else next.delete(item.key);
    }
    select(next);
  }
  function changeManagement(next: boolean) {
    rememberReset(undefined);
    manage(next);
  }
  function focusReview() {
    if (changes > 1) summary.current?.focus();
    else editor.current?.querySelector<HTMLElement>('input[type=search],select')?.focus();
  }
  return <fieldset className="assignment-fields" ref={editor} disabled={busy} onKeyDown={event => {
    if (!(event.target instanceof HTMLInputElement) || event.nativeEvent.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Enter') { event.preventDefault(); return; }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const inputs = zoneControls();
    const index = inputs.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    inputs[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
  }}>
    {zones.length > 0 && <>
      <FilterInput label="Filter zones" placeholder="Zone name or ID · ↓ to browse" value={query} change={filter}/>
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
        ref={element => { element?.setCustomValidity(warning); }} onChange={e => changeManagement(e.currentTarget.value === 'Yes')}>
        {management.choices?.map(choice => <option key={choice}>{choice}</option>)}
      </select>
      {warning && <small className="amber" role="status">{warning}</small>}
    </label>}
    {!!changes && <div className="assignment-review">
      <button className="plain reset" type="button" onClick={() => {
        rememberReset({selected, managed, query, onlySelected});
        select(original); manage(management?.initial === 'Yes'); filter(''); limit(false);
      }}>Reset changes</button>
      <details>
        <summary ref={summary}><ChevronRight size={15}/>{changes} {changes === 1 ? 'change' : 'changes'} to review</summary>
        {[...added, ...removed].map(zone => {
          const removing = original.has(zone.key);
          return <div className="row spread" key={zone.key}>
            <small className={removing ? 'amber' : ''}>{removing ? 'Remove' : 'Add'} · {zone.label}</small>
            <button type="button" className="plain" aria-label={'Revert ' + (removing ? 'removal' : 'addition') + ' of ' + zone.label}
              onClick={() => { focusReview(); toggle([zone], removing); }}>Revert</button>
          </div>;
        })}
        {managementChanged && <div className="row spread">
          <small>{managed ? 'Enable' : 'Disable'} management</small>
          <button type="button" className="plain" aria-label="Revert management change"
            onClick={() => { focusReview(); changeManagement(!managed); }}>Revert</button>
        </div>}
      </details>
    </div>}
    {reset && <button type="button" className="plain undo-assignment-reset" autoFocus onClick={() => {
      select(reset.selected); manage(reset.managed); filter(reset.query); limit(reset.onlySelected); rememberReset(undefined);
      focusReview();
    }}><RotateCcw size={14}/> Undo reset</button>}
  </fieldset>;
}

type Pixel = {x: number; y: number};
type SurveyTool = {kind: 'pixel'; position: Pixel} | {kind: 'marker'; index: number; coordinates: Coordinates};

function CoordinateEditor({marker, adding, issue, change, apply, cancel}: {
  marker: Extract<SurveyTool, {kind: 'marker'}>; adding: boolean; issue: ReturnType<typeof markerIssue>;
  change: (tool: SurveyTool) => void; apply: () => void; cancel: () => void;
}) {
  return <div className="coordinate-editor" role="group" aria-label="Marker coordinates">
    <strong>{adding ? 'Add' : 'Edit'} marker {marker.index + 1}</strong>
    <div className="coordinates">
      {coordinateFields.map(([key, label]) => <label key={key}>{label}
        <input type="text" aria-label={label} aria-invalid={issue?.field === key}
          aria-describedby="coordinate-hint" autoFocus={key === 'imageX'} autoComplete="off" spellCheck={false}
          inputMode="decimal" placeholder={key === 'worldY' ? 'Floor' : key.startsWith('image') ? 'px' : 'm'}
          value={marker.coordinates[key]} onChange={e => change({...marker,
            coordinates:{...marker.coordinates, [key]:e.currentTarget.value}})}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (!issue) apply();
            else e.currentTarget.closest('.coordinates')?.querySelector<HTMLInputElement>('[aria-invalid=true]')?.focus();
          }}/>
      </label>)}
    </div>
    <small id="coordinate-hint" role="status">
      <span className={issue ? 'amber' : 'mint'}>{issue?.message ?? 'Enter applies this row. Esc cancels.'}</span>
      <br/>Use metres for world coordinates. Leave Y blank for a floor point or enter absolute Y.
    </small>
    <div className="row spread wrap">
      <button type="button" className="plain" onClick={cancel}>Cancel edit</button>
      <button type="button" className="apply" onClick={apply} disabled={!!issue}><Check size={14}/> Apply marker</button>
    </div>
  </div>;
}

function Calibration({home, camera, owner, fields, saving, tool, setTool}: {
  home: string; camera: string; owner: boolean; fields: Input[]; saving: boolean;
  tool: SurveyTool | undefined; setTool: (tool: SurveyTool | undefined) => void;
}) {
  const picking = tool?.kind === 'pixel' ? tool.position : undefined;
  const editing = tool?.kind === 'marker' ? tool : undefined;
  const pick = (position: Pixel) => setTool({kind:'pixel', position});
  const canvas = useRef<HTMLCanvasElement>(null);
  const entry = useRef<HTMLTextAreaElement>(null);
  const repick = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const incompleteRow = useRef<number | undefined>(undefined);
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [markers, edit] = useState('');
  const [selected, select] = useState(0);
  const [undo, remember] = useState<{index: number; text: string; action: 'adding' | 'removing' | 'editing' | 'moving'}>();
  const [floor, setFloor] = useState('');
  const [forward, setForward] = useState('');
  const review = useMemo(() => reviewCalibration(markers, floor, forward), [markers, floor, forward]);
  const {rows, pixels, floorKnown, ground, raised, problem, problemIndex} = review;
  const duplicate = useMemo(() => duplicateMarker(review), [review]);
  const positions = useMemo(() => new Map(pixels.map(p => [p.index, p])), [pixels]);
  const active = Math.min(selected, rows.length - 1);
  const issue = editing && markerIssue(editing.coordinates, floorKnown ? review.floorY : undefined);
  const preview = picking ?? (editing && issue?.field !== 'imageX' && issue?.field !== 'imageY'
    ? {x:Number(editing.coordinates.imageX), y:Number(editing.coordinates.imageY)} : undefined);
  const highlighted = editing?.index ?? active;
  const pixel = positions.get(highlighted);
  // Draw the selected marker above overlaps and uncover the image while repositioning it.
  const plotted = pixel ? pixels.filter(point => point !== pixel).concat(preview ? [] : [pixel]) : pixels;
  const pair = /^(\s*)[^\s,]+(\s*,\s*|\s+)[^\s,]+/u.exec(rows[active] ?? '');
  useEffect(() => { entry.current?.setCustomValidity(problem); }, [problem]);
  useEffect(() => {
    if (incompleteRow.current === undefined || !entry.current) return;
    // A pasted survey may end in blank lines, after the new marker.
    const newline = markers.indexOf('\n', markerStart(markers, incompleteRow.current));
    const caret = newline < 0 ? markers.length : newline;
    incompleteRow.current = undefined;
    entry.current.focus();
    entry.current.setSelectionRange(caret, caret);
  }, [markers]);
  useEffect(() => {
    if (editing || !origin.current) return;
    (origin.current.disabled ? entry.current : origin.current)?.focus();
    origin.current = null;
  }, [editing]);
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
  function correct(index: number) {
    const row = rows[index];
    if (!entry.current || row === undefined) return;
    const start = markerStart(markers, index);
    select(index);
    entry.current.focus();
    entry.current.setSelectionRange(start, start + row.length);
  }
  function openCoordinates(index: number, button: HTMLButtonElement) {
    origin.current = button;
    setTool({kind:'marker', index, coordinates:markerCoordinates(rows[index])});
  }
  function update(index: number, line?: string) {
    const next = changeMarker(markers, rows, index, line);
    if (next !== markers) {
      remember({index, text:markers, action:line === undefined ? 'removing' : rows[index] === undefined ? 'adding' : 'editing'});
      edit(next);
      select(index);
    }
    setTool(undefined);
  }
  function finish(position?: Pixel) {
    if (position && pair) {
      const [original, indent = '', separator = ' '] = pair;
      const start = markerStart(markers, active);
      const next = indent + String(position.x) + separator + position.y;
      if (next !== original) {
        remember({index:active, text:markers, action:'moving'});
        edit(markers.slice(0, start) + next + markers.slice(start + original.length));
      }
    }
    setTool(undefined);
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
      setStatus('');
    } catch (err) { setStatus((ready ? 'Showing the previous still. ' : '') + message(err)); }
    finally { bytes?.fill(0); rgba?.fill(0); setBusy(false); }
  }
  const undoButton = undo && <button type="button" className="plain undo-marker" disabled={saving || !!tool}
    aria-label={'Undo ' + (undo.action === 'moving' ? 'pixel change for' : undo.action) + ' marker ' + (undo.index + 1)}
    onClick={() => { edit(undo.text); select(undo.index); remember(undefined); }}>
    <RotateCcw size={14}/> Undo {undo.action === 'moving' ? 'move' : undo.action === 'adding' ? 'add'
      : undo.action === 'removing' ? 'removal' : 'edit'}
  </button>;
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
            if (!ready || busy || saving || (!tool && rows.length >= 256)) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const x = Math.floor((event.clientX - rect.left) * 640 / rect.width);
            const y = Math.floor((event.clientY - rect.top) * 640 / rect.height);
            if (x < 0 || y < 0 || x > 640 || y > 640) return;
            if (picking) return finish({x, y});
            if (editing) {
              setTool({...editing, coordinates:{...editing.coordinates, imageX:String(x), imageY:String(y)}});
              return;
            }
            incompleteRow.current = rows.length;
            update(rows.length, `${x} ${y} `);
          }}/>
        {!ready && <div className="empty-preview"><Camera size={26}/>Local still · 640 × 640</div>}
        <svg viewBox="0 0 640 640" aria-hidden="true">
          {plotted.map(({x, y, index}) => {
            const cx = Math.max(17, Math.min(623, x));
            const cy = Math.max(17, Math.min(623, y));
            const color = index === problemIndex ? '#ffbbab' : index === highlighted ? '#ffda9e' : '#9ce3c9';
            return <g key={index}>
              {(x !== cx || y !== cy) && <line x1={x} y1={y} x2={cx} y2={cy} stroke={color} strokeWidth="3"/>}
              <circle cx={cx} cy={cy} r="15" fill={color} stroke="#122625" strokeWidth="2"/>
              <text x={cx} y={cy+5} fontSize={index < 99 ? 15 : 13} fontWeight="700" textAnchor="middle" fill="#122625">{index+1}</text>
            </g>;
          })}
          {preview && <g transform={`translate(${preview.x} ${preview.y})`}>
            <path d="M-21 0h42M0 -21v42" stroke="#122625" strokeWidth="7"/>
            <path d="M-21 0h42M0 -21v42" stroke="#ffda9e" strokeWidth="3"/>
          </g>}
        </svg>
      </div>
      <div className="row spread wrap">
        <button type="button" onClick={fetchFrame} disabled={busy || saving || !!picking}><Crosshair size={15}/> {ready ? 'New still' : 'Get local still'}</button>
        {undoButton}
      </div>
      <small id="pixel-instructions" role="status">{picking
        ? `${picking.x}, ${picking.y} · Click or arrows · Shift ×10 · Enter sets · Esc cancels`
        : status || (!ready ? 'Only this window receives the still. Close to discard it.'
          : editing ? 'Click the still to set the image coordinates for marker ' + (editing.index + 1) + '.'
          : 'Click to add a marker. Use Re-pick pixel to move one.')}</small>
    </div>}
    <div className="marker-entry">
      {editing && <CoordinateEditor marker={editing} adding={editing.index === rows.length}
        issue={issue} change={setTool} cancel={() => setTool(undefined)}
        apply={() => update(editing.index, markerLine(editing.coordinates, rows[editing.index]))}/>}
      <div hidden={!!editing}>
        <label htmlFor="marker-points">Image X Y · World X Z · Optional height Y</label>
        <textarea name="points" id="marker-points" ref={entry} value={markers} required spellCheck={false} rows={7}
          readOnly={saving || !!tool} autoComplete="off" aria-describedby="marker-feedback"
          onChange={e => { remember(undefined); edit(e.currentTarget.value); }}
          placeholder={'320 480 0.4 2.2\n215 140 1.0 2.0 1.65'}/>
        <small id="marker-feedback" role="status">
          {floorKnown && <>{ground} floor · {raised} raised<br/></>}
          {problem ? <span className="amber">{problem}</span> : raised === 0 ? 'Floor only. Eye height will remain uncalibrated.'
            : 'Marker rows complete. The controller will check the fit.'}
        </small>
        {problemIndex !== undefined && <button className="plain" type="button" disabled={saving || !!picking}
          onClick={() => correct(problemIndex)}>Edit marker {problemIndex + 1}</button>}
        {duplicate && <small className="amber" role="status">
          Marker {duplicate.index + 1} has the same {duplicate.kind} as marker {duplicate.other + 1}.{' '}
          <button className="plain" type="button" disabled={saving || !!picking}
            onClick={() => correct(duplicate.index)}>Check marker {duplicate.index + 1}</button>
        </small>}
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
        <div className="row wrap marker-actions">
          <button type="button" className="plain add-marker" disabled={!!tool || saving || rows.length >= 256}
            onClick={event => openCoordinates(rows.length, event.currentTarget)}>Add marker</button>
          {rows.length > 0 && rows.length <= 256 && <>
            <button type="button" className="plain" aria-label={'Edit coordinates for marker ' + (active + 1)}
              disabled={!!tool || saving} onClick={event => openCoordinates(active, event.currentTarget)}>Edit coordinates</button>
            <button type="button" className="plain remove-marker" aria-label={'Remove marker ' + (active + 1)}
              disabled={!!tool || saving} onClick={() => update(active)}><Trash2 size={14}/> Remove</button>
          </>}
          {!owner && undoButton}
        </div>
      </div>
    </div>
    {fields.map(input => input.key === 'points' ? null : input.key === 'floor' || input.key === 'forward' ?
      <label key={input.key}>{input.label}
        <input name={input.key} required autoComplete="off" spellCheck={false} maxLength={8192}
          readOnly={saving || !!tool}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
          }}
          onChange={event => (input.key === 'floor' ? setFloor : setForward)(event.currentTarget.value)}/>
      </label> : <Field key={input.key} input={input} disabled={saving || !!tool}/>)}
  </div>;
}

export interface Review {
  action: Action;
  revision?: number | undefined;
  worldRevision?: number | undefined;
  fixture?: RuntimeSnapshot['lights'][number] | undefined;
  overrides?: RuntimeSnapshot['lights'] | undefined;
  home: string;
}

export function ReviewForm({review, owner, submit, close, error, busy}: {
  review: Review; owner: boolean; submit: (fields: Record<string, string>) => void; close: () => void; error: string; busy: boolean;
}) {
  const {action, revision, home, fixture} = review;
  const calibrating = action.key === 'calibrate';
  const [tool, setTool] = useState<SurveyTool>();
  const correction = action.key === 'reconcile' ? action.fields?.find(field => field.key === 'count') : undefined;
  const [draft, setCount] = useState(correction?.initial ?? '');
  const count = correction ? parseOccupancyCount(draft) : undefined;
  const classification = action.key === 'classify';
  const invalid = !!tool || (!!correction && count === undefined) || (classification && !owner);
  const cancelTool = tool ? () => setTool(undefined) : undefined;
  return <Dialog title={action.label} close={cancelTool ?? close} cancel={cancelTool} wide={calibrating && owner}>
    <form onSubmit={event => {
      event.preventDefault();
      if (busy || invalid) return;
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
          {fixture.overrideMode !== 'auto' && <small>{returnDescription(fixture.overrideUntil)}</small>}
          {action.key === 'auto' && <small>Auto releases the override. Assigned zones can request light again.</small>}
          {!fixture.managed && <small className="amber">This fixture is unmanaged. The controller will not operate it.</small>}
        </div>}
        {fixture && (action.key === 'on' || action.key === 'off') && <label>Return to Auto
          <select name="returnToAuto" defaultValue="manual" disabled={busy}>
            {returnChoices(fixture.managed, fixture.zoneIds.length > 0).map(option =>
              <option key={option} value={option}>{returnLabels[option]}</option>)}
          </select>
          <small>Timed holds start on acceptance. Empty rooms require fresh, confirmed readings in every assigned room.</small>
        </label>}
        {review.overrides && <div className="control-review">
          {review.overrides.map(light => <div key={light.id}>
            <strong>{light.displayName} · {light.overrideMode.replaceAll('_', ' ')}</strong>
            <small>{light.entityId} · {returnDescription(light.overrideUntil)}</small>
          </div>)}
        </div>}
        {action.key === 'register' && <p>Use at least 12 characters for your password. Keep an authenticator nearby.</p>}
        {action.key === 'server' && <p>Enter your coordinator’s HTTPS address, including any path prefix. The private stack uses http://127.0.0.1:8787 on this computer.</p>}
        {action.key === 'setupEdge' && <p>Use host networking and a trusted HTTPS name. Next you’ll choose the RTMO-S model, certificate and key.</p>}
        {action.key === 'exportSnapshot' && <p>The file includes all readings, including those hidden by your filters.</p>}
        {calibrating && <p>For camera <strong>{action.target}</strong>, mark at least four floor points and three raised points for eye height.
          Use metres and the normalized 640 px image. Enter absolute world Y for height.</p>}
        {calibrating && action.target && action.fields ? <Calibration home={home} camera={action.target} owner={owner} fields={action.fields}
          saving={busy} tool={tool} setTool={setTool}/>
          : action.key === 'assign' && action.fields ? <Assignments fields={action.fields} busy={busy}/>
          : classification && !owner ? <p className="amber">Only an Owner can review fixture classification here.</p>
          : classification && action.target && action.fields ? <Classification fields={action.fields} target={action.target} busy={busy}/>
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
        <button type="button" className="ghost" disabled={busy} onClick={cancelTool ?? close}>Cancel</button>
        <button type="submit" className={action.key === 'deleteAccount' ? 'danger' : 'primary'} disabled={busy || invalid}>
          <Check size={16}/>{busy ? 'Working…' : action.submit ?? action.label}
        </button>
      </div>
    </form>
  </Dialog>;
}
