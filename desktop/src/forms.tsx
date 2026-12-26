import {useEffect, useRef, useState, type ReactNode} from 'react';
import {Camera, Check, Crosshair, EyeOff, Eye, Trash2, X} from 'lucide-react';
import type {Action, Input} from './contracts';

export function message(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
    : 'Could not finish the request. Please try again.';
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

function Calibration({home, camera}: {home: string; camera: string}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [markers, edit] = useState('');
  const rows = markers.trim().split(/\r?\n/u).filter(Boolean);
  const measured = rows.map(row => row.trim().split(/[,\t ]+/u).map(Number));
  const high = measured.filter(values => values.length === 5).length;
  async function fetchFrame() {
    setBusy(true);
    setStatus('Waiting for a local frame…');
    try {
      const bytes = await window.lumen.frame(home, camera);
      const target = canvas.current?.getContext('2d');
      if (!target) return;
      if (bytes.byteLength !== 640 * 640 * 3) throw new Error('The local frame is incomplete.');
      const frame = target.createImageData(640, 640);
      const rgba = frame.data;
      for (let i = 0, k = 0; i < bytes.length; i += 3, k += 4) {
        rgba[k] = bytes[i] ?? 0;
        rgba[k+1] = bytes[i+1] ?? 0;
        rgba[k+2] = bytes[i+2] ?? 0;
        rgba[k+3] = 255;
      }
      target.putImageData(frame, 0, 0);
      bytes.fill(0);
      rgba.fill(0);
      setReady(true);
      setStatus('Click a marker, then finish its row with the measured coordinates.');
    } catch (err) { setStatus(message(err)); }
    finally { setBusy(false); }
  }
  return <div className="alignment">
    <div className="alignment-image">
      <div className="sensor-frame">
        <canvas width="640" height="640" ref={canvas} aria-label="Local camera reference, 640 by 640 pixels"
          onClick={event => {
            if (!ready || busy || rows.length >= 256) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const x = Math.floor((event.clientX - rect.left) * 640 / rect.width);
            const y = Math.floor((event.clientY - rect.top) * 640 / rect.height);
            edit(rows.concat(`${x} ${y} `).join('\n'));
          }}/>
        {!ready && <div className="empty-preview"><Camera size={26}/>Local still · 640 × 640</div>}
        <svg viewBox="0 0 640 640" aria-hidden="true">
          {measured.map(([x,y], i) => x !== undefined && y !== undefined && Number.isFinite(x+y) &&
            <g key={i} transform={`translate(${x},${y})`}>
              <circle r="11" fill="#9ce3c9" stroke="#122625" strokeWidth="2"/>
              <text y="5" fontSize="14" fontWeight="700" textAnchor="middle" fill="#122625">{i+1}</text>
            </g>)}
        </svg>
      </div>
      <div className="row spread">
        <button type="button" onClick={fetchFrame} disabled={busy}><Crosshair size={15}/> {ready ? 'New still' : 'Get local still'}</button>
        <button type="button" className="plain" disabled={!rows.length} onClick={() => edit(rows.slice(0,-1).join('\n'))}>
          <Trash2 size={14}/> Undo last marker
        </button>
      </div>
      <small role="status">{status || 'Only this window receives the still. Close to discard it.'}</small>
    </div>
    <label>Image X Y · World X Z · Optional height Y
      <textarea name="points" value={markers} required spellCheck={false} rows={7} onChange={e => edit(e.currentTarget.value)}
        placeholder={'320 480 0.4 2.2\n215 140 1.0 2.0 1.65'}/>
      <small>{rows.length} markers · {high} with an explicit height</small>
    </label>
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
        {calibrating && <p>Mark at least four surveyed floor points and three raised points at different positions. Use metres and the normalized 640 px image. Floor-only alignment cannot prove eye height.</p>}
        {action.fields?.map(input => calibrating && owner && input.key === 'points' && action.target
          ? <Calibration key={input.key} home={home} camera={action.target}/>
          : <Field key={input.key} input={input}/>)}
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
