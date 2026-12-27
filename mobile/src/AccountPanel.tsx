import React, {useEffect, useMemo, useRef, useState} from 'react';
import {AppState, Share, Text, View} from 'react-native';
import {deletionBlocked, householdImpact, sessionReview, type AccountHousehold, type AccountOverview, type AuthenticatorReplacement} from '../../shared/account';
import {matchWords} from '../../shared/live-status';
import {ApiError, type AccountAction, type Api} from './api';
import type {Controller} from './controller';
import {Button, confirm, Field, SearchField, styles} from './ui';
import {useSavedPasses} from './SavedPasses';

type Panel = 'summary' | 'sessions' | 'accept' | 'delete' | 'invite' | 'authenticator';
type Replacement =
  | {step: 'save'; setup: AuthenticatorReplacement}
  | {step: 'verify' | 'check'; replacementId: string};

async function reloadAccount(api: Api, action: AccountAction) {
  try { return await api.account(action); }
  catch (error) {
    if (error instanceof ApiError && error.sessionRejected) throw error;
    return undefined;
  }
}

const sessionBatch = 10;

function SessionReview({controller, sessions, busy, back, refresh, revoke}: {
  controller: Controller; sessions: AccountOverview['sessions']; busy: boolean;
  back: () => void; refresh: () => void; revoke: (id: string) => Promise<void>;
}) {
  const [term, search] = useState('');
  const [limit, setLimit] = useState(sessionBatch);
  // A confirmation belongs only to this review, even if the account stays signed in.
  const review = useRef<AccountOverview['sessions'] | null>(sessions);
  const prompt = useRef(0);
  useEffect(() => {
    review.current = sessions;
    return () => { review.current = null; };
  }, [sessions]);
  const {current, others, duplicates} = useMemo(() => {
    const list = sessionReview(sessions);
    const seen = new Set<string>(), duplicates = new Set<string>();
    const others = list.others.map(({session,clientCount,clientNumber}) => {
      const signedIn = new Date(session.createdAt).toLocaleString();
      const label = session.client + ' · ' + signedIn;
      if (seen.has(label)) duplicates.add(label);
      seen.add(label);
      return {session, signedIn, label, clientCount, clientNumber};
    });
    return {current:list.current, others, duplicates};
  }, [sessions]);
  const match = term.trim() ? matchWords(term) : undefined;
  const matches = match ? others.filter(row => match(row.label)) : others;
  const visible = matches.slice(0,limit);
  return <>
    <Text style={styles.title} accessibilityRole="header">Active sessions</Text>
    <Text style={styles.label} accessibilityLiveRegion="polite">
      {`${sessions.length} total · ${others.length} other ${others.length === 1 ? 'session' : 'sessions'}`}
    </Text>
    <View style={styles.row}>
      <Button title="Back to account" tone="quiet" disabled={busy} onPress={() => { ++prompt.current; back(); }}/>
      <Button title="Refresh account" tone="quiet" disabled={busy} onPress={() => { ++prompt.current; refresh(); }}/>
    </View>
    {current && <>
      <Text style={styles.label} accessibilityRole="header">{'This phone · ' + current.client}</Text>
      <Text style={styles.note}>Signed in {new Date(current.createdAt).toLocaleString()} · Expires {new Date(current.expiresAt).toLocaleString()}</Text>
    </>}
    <Text style={styles.label} accessibilityRole="header">Other sessions</Text>
    <Text style={styles.note}>Each client reports its own type. Other sign-ins appear newest first.</Text>
    <Text style={styles.note}>Local mapping access is separate. For a lost phone, an Owner must also revoke every matching session in Paired phones in Studio for each property.</Text>
    {duplicates.size > 0 && <Text style={styles.note}>Entry numbers distinguish matching times in this list. They don’t identify devices.</Text>}
    {(others.length >= 5 || !!term) && <SearchField label="Search other sessions" placeholder="Client or sign-in date"
      value={term} onChange={text => { search(text); setLimit(sessionBatch); }}/>}
    {!!visible.length && (match || matches.length > sessionBatch) && <Text style={styles.note} accessibilityLiveRegion="polite">
      {`Showing ${visible.length} of ${matches.length} ${match ? 'matching ' : ''}${matches.length === 1 ? 'session' : 'sessions'}`}
    </Text>}
    {!visible.length && <Text style={styles.label} accessibilityLiveRegion="polite">
      {others.length ? 'No matching sessions.' : 'No other active sessions.'}
    </Text>}
    {visible.map(({session, signedIn, label, clientCount, clientNumber}) => {
      const number = duplicates.has(label) ? ' · Entry ' + clientNumber : '';
      const dates = 'Signed in ' + signedIn + ' · Expires ' + new Date(session.expiresAt).toLocaleString();
      return <View key={session.id}>
        <Text style={styles.label}>{session.client + number}</Text>
        <Text style={styles.note}>{dates}</Text>
        <Button title={`Sign out ${session.client} session` + (clientCount > 1 ? ' · ' + signedIn : '') + number}
          tone="danger" disabled={busy} onPress={() => {
            if (review.current !== sessions || controller.getSnapshot().busy) return;
            const selected = ++prompt.current;
            void controller.confirm(
              () => confirm('End this coordinator session?',
                session.client + number + '\n' + dates + '\nLocal controller pairings stay active.'),
              () => selected === prompt.current && review.current === sessions ? revoke(session.id) : Promise.resolve(),
            );
          }}/>
      </View>;
    })}
    {visible.length < matches.length && <Button title="Show more sessions" tone="quiet"
      onPress={() => setLimit(n => n + sessionBatch)}/>}
  </>;
}

function propertyCount(household: AccountHousehold) {
  const count = household.properties.length;
  return count + (count === 1 ? ' property' : ' properties');
}

function HouseholdProperties({household}: {household: AccountHousehold}) {
  return <>{household.properties.map(p => <Text key={p.id} style={styles.note}>
    {p.name + ' · ' + p.id + (p.paired ? ' · controller paired' : ' · no controller paired')}
  </Text>)}</>;
}

function HouseholdDirectory({households, label, invite}: {
  households: AccountOverview['households'];
  label: (item: AccountHousehold) => string;
  invite: (item: AccountHousehold) => React.ReactNode;
}) {
  const [term, search] = useState('');
  const [expanded, expand] = useState('');
  const match = term.trim() ? matchWords(term) : undefined;
  const visible = match ? households.filter(h => {
    const identity = [h.name, h.id, h.role].join(' ');
    return match(identity) || h.properties.some(p => match([identity, p.name, p.id].join(' ')));
  }) : households;
  if (!households.length) return null;
  return <>
    <Text style={styles.label} accessibilityRole="header">Households</Text>
    {(households.length > 1 || households.some(h => h.properties.length >= 5)) &&
      <SearchField label="Search households" placeholder="Household, property, ID or role" value={term} onChange={search}/>}
    {match && <Text style={styles.note} accessibilityLiveRegion="polite">
      {visible.length ? `${visible.length} of ${households.length} ${households.length === 1 ? 'household' : 'households'}`
        : 'No matching households.'}
    </Text>}
    {visible.map(h => {
      const open = !!match || expanded === h.id;
      const title = label(h);
      return <View key={h.id}>
        <Text style={styles.label}>{title + ' · ' + h.role + ' · ' + propertyCount(h)}</Text>
        {open && <HouseholdProperties household={h}/>}
        <View style={styles.row}>
          {!match && h.properties.length > 0 && <Button title={open ? 'Hide properties' : 'Show properties'}
            accessibilityLabel={(open ? 'Hide' : 'Show') + ' properties for ' + title}
            tone="quiet" onPress={() => expand(open ? '' : h.id)}/>}
          {invite(h)}
        </View>
      </View>;
    })}
  </>;
}

export function AccountPanel({controller, busy, reviewSaved}: {
  controller: Controller; busy: boolean; reviewSaved: () => void;
}) {
  const [account, setAccount] = useState<AccountOverview>();
  const [panel, show] = useState<Panel>('summary');
  const local = useSavedPasses(controller.mapping, panel === 'delete');
  const [household, choose] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newCode, setNewCode] = useState('');
  const [replacement, setReplacement] = useState<Replacement>();
  const [invitation, setInvitation] = useState('');
  const invitationReview = useRef<symbol | null>(null);
  const [message, setMessage] = useState('');
  function clearPrivate() {
    invitationReview.current = null;
    setNewCode('');
    setEmail('');
    setPassword('');
    setCode('');
    setInvitation('');
    setMessage('');
  }
  function reset(next: Panel = 'summary') {
    clearPrivate();
    setReplacement(undefined);
    show(next);
  }
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') return;
      clearPrivate();
      // A same-phone authenticator needs an app switch. Keep only the opaque ID after saving.
      show(current => current === 'authenticator' ? current : 'summary');
      setReplacement(current => current?.step === 'save' ? undefined : current);
    });
    return () => { invitationReview.current = null; subscription.remove(); };
  }, []);
  useEffect(() => {
    if (replacement?.step !== 'save') return;
    const timer = setTimeout(() => {
      setReplacement(undefined);
      setMessage('Setup expired. Prepare a new authenticator and save the new codes.');
    }, 10 * 60_000);
    return () => clearTimeout(timer);
  }, [replacement]);
  const refresh = () => {
    if (panel === 'sessions' && account) {
      setMessage('');
      void controller.accountAction(reloadAccount, updated => {
        setAccount(updated);
        if (!updated) setMessage('Could not refresh active sessions. Load account details to try again.');
      });
      return;
    }
    reset();
    setAccount(undefined);
    void controller.accountAction((api, action) => api.account(action), setAccount);
  };
  const change = (write: (api: Api, action: AccountAction) => Promise<void>, success: string, next: Panel) =>
    controller.accountAction(async (api, action) => {
      setMessage('');
      await write(api, action);
      if (!action.current()) return;
      return reloadAccount(api, action);
    }, updated => {
      reset(next);
      setAccount(updated);
      setMessage(updated ? success : success + ' Reload account details to see the latest changes.');
    });
  function replacementResult(result: 'replaced' | 'pending' | 'unavailable' | undefined) {
    if (result !== 'replaced') return;
    reset();
    setAccount(undefined);
    setMessage('Authenticator replaced. Use your new codes. Other coordinator sessions ended. Local pairings stay active.');
  }
  function replace(replacementId: string) {
    void controller.accountAction(async (api, action) => {
      const approved = await confirm('Replace authenticator?',
        'On success, the old key and recovery codes stop working and all other coordinator sessions end. This sign-in and local pairings stay active.');
      if (!approved || !action.current()) return;
      clearPrivate();
      // If the response arrives in the background, offer a status check on return.
      setReplacement({step:'check', replacementId});
      try {
        return await api.replaceAuthenticator({replacementId, password, code, newCode}, action);
      } catch (error) {
        if (action.current()) {
          const stale = error instanceof ApiError && (error.status === 401 || error.code === 'replacement_changed');
          setReplacement(stale ? undefined : {step:'verify', replacementId});
        }
        throw error;
      }
    }, replacementResult);
  }
  function cancelSetup(replacementId: string) {
    reset();
    void controller.accountAction((api, action) => api.cancelAuthenticatorReplacement(replacementId, action),
      cancelled => setMessage(cancelled ? 'Setup cancelled.' :
        'Setup cleared on this phone. Could not confirm cancellation. An unfinished setup expires after 10 minutes.'));
  }
  const target = account?.households.find(h => h.id === household);
  // Qualify duplicate names before filtering to keep each invitation identifiable in every view.
  const duplicates = useMemo(() => {
    const seen = new Set<string>(), repeated = new Set<string>();
    for (const h of account?.households ?? []) {
      const name = h.name.trim().toLowerCase();
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
    }
    return repeated;
  }, [account]);
  const householdLabel = (h: AccountHousehold) =>
    duplicates.has(h.name.trim().toLowerCase()) ? h.name + ' · ' + h.id : h.name;
  function inviteOwner(h: AccountHousehold) {
    return h.role === 'owner' && <Button title={`Invite Owner to ${householdLabel(h)}`} tone="quiet" disabled={busy}
      onPress={() => { choose(h.id); reset('invite'); }}/>;
  }
  const notice = !!message && <Text style={styles.highlight} accessibilityLiveRegion="polite">{message}</Text>;
  return <View style={styles.card}>
    <Text style={styles.kicker}>ACCOUNT & PRIVACY</Text>
    <Text style={styles.label} selectable>{account?.email ?? controller.api.origin}</Text>
    {!account ? <Button title="Load account details" disabled={busy} onPress={refresh}/> : <>
      {panel === 'summary' && <>
        <Text style={styles.note}>{controller.api.origin}</Text>
        <Button title={`Active sessions (${account.sessions.length})`} disabled={busy} onPress={() => reset('sessions')}/>
        <Button title="Replace authenticator" tone="quiet" disabled={busy} onPress={() => reset('authenticator')}/>
        <Button title="Export personal data" disabled={busy} tone="quiet" onPress={() => {
          void controller.confirm(
            () => confirm('Share a private JSON copy?', 'Choose a trusted destination for your email, memberships, sign-in dates and retained activity.'),
            () => controller.accountAction((api, action) => api.exportAccount(account, action), data => {
              void Share.share({title: 'LumenSight account', message: data}).catch(() =>
                setMessage('Sharing failed. Retry or save the full JSON file in Desktop → Account details.'));
            }),
          );
        }}/>
        <HouseholdDirectory households={account.households} label={householdLabel} invite={inviteOwner}/>
        <Button title="Accept invitation" tone="quiet" disabled={busy} onPress={() => reset('accept')}/>
        <Button title="Review account deletion" tone="danger" disabled={busy} onPress={() => reset('delete')}/>
      </>}
      {panel === 'authenticator' && <>
        <Text style={styles.title}>Replace authenticator</Text>
        {!replacement && <>
          <Text style={styles.note}>You’ll need your password and a code from your current authenticator or an unused old recovery code.</Text>
          <Text style={styles.note}>A new setup lasts 10 minutes and replaces any unfinished setup in this sign-in. Preparing a key won’t change how you sign in.</Text>
          <Button title="Prepare new authenticator" disabled={busy} onPress={() => {
            clearPrivate();
            void controller.accountAction((api, action) => api.prepareAuthenticatorReplacement(action),
              setup => setReplacement({step:'save', setup}));
          }}/>
        </>}
        {replacement?.step === 'save' && <>
          <Text style={styles.note}>Save this setup key and all eight recovery codes privately offline. They appear only here. Continue before switching apps or you’ll need a new setup.</Text>
          <Text style={styles.label}>Setup key · time-based code</Text>
          <Text style={styles.highlight} selectable>{replacement.setup.totpSecret}</Text>
          <Text style={styles.label}>New recovery codes</Text>
          <Text style={styles.highlight} selectable>{replacement.setup.recoveryCodes.join('\n')}</Text>
          <Text style={styles.note}>Finish by {new Date(replacement.setup.expiresAt).toLocaleTimeString()}. Keep your old codes until replacement is confirmed.</Text>
          <Button title="I saved my new recovery codes" disabled={busy}
            onPress={() => setReplacement({step:'verify', replacementId:replacement.setup.replacementId})}/>
        </>}
        {replacement?.step === 'verify' && <>
          <Text style={styles.note}>Add the saved key as a new time-based LumenSight entry. You can switch apps now. Get both codes before typing. Leaving clears the fields. Use six-digit codes or a full old recovery code with hyphens.</Text>
          <Field label="Current password" value={password} onChange={setPassword} secret/>
          <Field label="Current authenticator or old recovery code" value={code} onChange={setCode} secret/>
          <Field label="New authenticator code" value={newCode} onChange={setNewCode} numeric secret/>
          <Button title="Replace authenticator" onPress={() => replace(replacement.replacementId)}
            disabled={busy || !password || !/^(?:\d{6}|(?:[A-F0-9]{5}-){3}[A-F0-9]{5})$/i.test(code.trim()) ||
              !/^\d{6}$/.test(newCode.trim())}/>
        </>}
        {replacement?.step === 'check' && <>
          <Text style={styles.note} accessibilityLiveRegion="polite">{busy ? 'Checking replacement…' :
            'Replacement is unconfirmed. Keep this sign-in open and both sets of codes safe. Check the status before making more changes. If it stays unconfirmed, try signing in on another device with your new authenticator.'}</Text>
          <Button title="Check replacement status" disabled={busy} onPress={() => {
            void controller.accountAction((api, action) =>
              api.authenticatorReplacementStatus(replacement.replacementId, action), replacementResult);
          }}/>
          <Button title="Back to account" tone="quiet" disabled={busy} onPress={() => {reset(); setAccount(undefined);}}/>
        </>}
        {replacement && replacement.step !== 'check' && <Button title="Cancel setup" tone="quiet" disabled={busy}
          onPress={() => cancelSetup(replacement.step === 'save' ? replacement.setup.replacementId : replacement.replacementId)}/>}
      </>}
      {panel === 'sessions' && <>
        {notice}
        <SessionReview key={account.id} controller={controller} sessions={account.sessions} busy={busy}
          back={() => reset()} refresh={refresh}
          revoke={id => change(api => api.revokeSession(id), 'Coordinator session ended. Local pairings stay active.', 'sessions')}/>
      </>}
      {panel === 'invite' && target?.role === 'owner' && <>
        <Text style={styles.title}>{householdLabel(target)}</Text>
        {invitation ? <>
          <Text style={styles.note}>Share privately. This code can be used once in the next seven days.</Text>
          <Text style={styles.highlight} selectable>{invitation}</Text>
        </> : <>
          <Text style={styles.note}>Owner access covers this household and all its current and future properties.</Text>
          <HouseholdProperties household={target}/>
          <Field label="New Owner email" inputMode="email" value={email} editable={!busy}
            onChange={text => { invitationReview.current = null; setEmail(text); }}/>
          <Button title="Create Owner invitation" disabled={busy || !email.trim()} onPress={() => {
            const review = Symbol();
            invitationReview.current = review;
            void controller.confirm(
              () => confirm('Give full Owner access?', email + ' will control every property in ' +
                householdLabel(target) + ' after acceptance. This household currently has ' + propertyCount(target) + '.'),
              () => review === invitationReview.current
                ? controller.accountAction((api, action) => api.inviteOwner(target.id, email, action), setInvitation)
                : Promise.resolve(),
            );
          }}/>
        </>}
      </>}
      {panel === 'accept' && <>
        <Field label="One-time invitation" value={code} onChange={setCode} secret/>
        <Button title="Join household" disabled={busy || !code.trim()} onPress={() => {
          void controller.confirm(
            () => confirm('Accept this invitation?', 'This includes Owner responsibilities if offered.'),
            () => change((api, action) => api.acceptInvitation(code, action), 'Invitation accepted. Refresh properties to see your access.', 'summary'),
          );
        }}/>
      </>}
      {panel === 'delete' && <>
        <Text style={styles.title}>Review account deletion</Text>
        <Text style={styles.note}>All sessions and invitations end. Export your data first. Local files, pairings and saved passes stay on their devices.</Text>
        <Text style={styles.highlight} accessibilityLiveRegion="polite">{local.warning}</Text>
        <Button title="Review saved passes" tone="quiet" disabled={busy} onPress={reviewSaved}/>
        {account.households.map(h => <View key={h.id}>
          <Text style={styles.label}>{householdLabel(h)} · {h.role}</Text>
          <Text style={styles.highlight}>{householdImpact(h)}</Text>
          <HouseholdProperties household={h}/>
          {(h.outcome === 'transfer' || h.outcome === 'release') && inviteOwner(h)}
        </View>)}
        {!deletionBlocked(account) && <>
          <Field label="Type your account email" value={email} onChange={setEmail}/>
          <Field label="Current password" value={password} onChange={setPassword} secret/>
          <Field label="Authenticator or recovery code" value={code} onChange={setCode} secret/>
          <Button title="Delete account permanently" tone="danger"
            disabled={busy || local.status === 'loading' || email.trim().toLowerCase() !== account.email || !password || !code.trim()}
            onPress={() => {
              void controller.confirm(
                () => confirm('Permanently delete ' + account.email + '?',
                  'This removes your account and the listed private households. This cannot be undone. ' + local.warning),
                () => {
                  setPassword('');
                  setCode('');
                  return controller.deleteAccount(account.review, email, password, code);
                },
              );
            }}/>
        </>}
      </>}
      {!replacement && panel !== 'sessions' && <>
        {panel !== 'summary' && <Button title="Back to account" tone="quiet" disabled={busy} onPress={() => reset()}/>}
        <Button title="Refresh account" tone="quiet" disabled={busy} onPress={refresh}/>
      </>}
    </>}
    {(!account || panel !== 'sessions') && notice}
  </View>;
}
