import {useEffect, useRef, useState} from 'react';
import {Search} from 'lucide-react';
import './setting-finder.css';

interface Match {title: string; target: HTMLElement}

// Index only the labels explicitly attached to controls. Release text, file
// names and other operator data never become search suggestions.
function matches(field: HTMLInputElement) {
  const words = field.value.toLowerCase().trim().split(/\s+/u);
  const targets = field.closest('.settings-page')?.querySelectorAll<HTMLElement>('[data-setting]');
  const results: Match[] = [];
  for (const target of targets ?? []) {
    const {setting, terms = ''} = target.dataset;
    if (!setting) continue;
    const text = (setting + ' ' + terms).toLowerCase();
    if (words.every(word => text.includes(word))) results.push({title: setting, target});
  }
  return results;
}

export function focusSetting(target: HTMLElement) {
  if (!target.isConnected) return;
  if (target instanceof HTMLDetailsElement) target.open = true;
  const control = target.querySelector<HTMLElement>('button[aria-pressed=true]:enabled') ??
    target.querySelector<HTMLElement>('summary, button:enabled, input:enabled') ?? target;
  control.focus({preventScroll: true});
  target.scrollIntoView({block: 'center'});
}

export function SettingFinder({choices}: {choices: readonly {title: string; current: string}[]}) {
  const [query, search] = useState('');
  const [results, update] = useState<Match[]>([]);
  const [index, select] = useState(0);
  const active = useRef<HTMLButtonElement>(null);
  const open = !!query.trim();
  const current = open ? results[index] : undefined;
  useEffect(() => { active.current?.scrollIntoView({block: 'nearest'}); }, [index, results]);
  function close() {
    search('');
    update([]);
    select(0);
  }
  function jump({target}: Match) {
    close();
    focusSetting(target);
  }
  return <div className="setting-finder search"
    onBlur={event => {if (!event.currentTarget.contains(event.relatedTarget)) close();}}>
    <Search size={16}/>
    <input type="search" role="combobox" aria-label="Find a setting" placeholder="Find a setting"
      maxLength={100} autoComplete="off" value={query} aria-autocomplete="list" aria-expanded={open}
      aria-controls={open ? 'setting-results' : undefined}
      aria-activedescendant={current ? 'setting-result-' + index : undefined}
      onChange={event => {
        search(event.currentTarget.value);
        update(event.currentTarget.value.trim() ? matches(event.currentTarget) : []);
        select(0);
      }}
      onKeyDown={event => {
        if (!open || event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (!current) return;
        if (event.key === 'Enter') { event.preventDefault(); jump(current); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          select((index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
        }
      }}/>
    {open && <div id="setting-results" role="listbox" aria-label="Matching settings">
      {results.map((match, offset) => <button role="option" key={match.title}
        id={'setting-result-' + offset} aria-selected={offset === index} tabIndex={-1}
        ref={offset === index ? active : undefined} onMouseDown={event => event.preventDefault()}
        onClick={() => jump(match)}>
        <span>{match.title}</span>
        <span className="setting-value">{choices.find(choice => choice.title === match.title)?.current}</span>
      </button>)}
      {!results.length && <small role="status">No matching settings</small>}
    </div>}
  </div>;
}
