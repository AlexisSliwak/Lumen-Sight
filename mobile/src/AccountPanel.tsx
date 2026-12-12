import React, {useEffect, useState} from 'react';
import {AppState, Share, Text, View} from 'react-native';
import {deletionBlocked, householdImpact, type AccountOverview} from '../../shared/account';
import type {Controller} from './controller';
import {Button, confirm, Field, styles} from './ui';

type Panel = 'summary' | 'sessions' | 'accept' | 'delete' | 'invite';

export function AccountPanel({controller, busy}: {controller: Controller; busy: boolean}) {
  const [account, setAccount] = useState<AccountOverview>();
  const [panel, show] = useState<Panel>('summary');
  const [household, choose] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [invitation, setInvitation] = useState('');
  const [message, setMessage] = useState('');
  function reset(next: Panel = 'summary') {
    show(next);
    setEmail('');
    setPassword('');
    setCode('');
    setInvitation('');
    setMessage('');
  }
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') reset();
    });
    return () => subscription.remove();
  }, []);
  const refresh = () => {
    reset();
    setAccount(undefined);
    void controller.accountAction(api => api.account(), setAccount);
  };
  const target = account?.households.find(h => h.id === household);
  return <View style={styles.card}>
    <Text style={styles.kicker}>ACCOUNT & PRIVACY</Text>
    <Text style={styles.label} selectable>{account?.email ?? controller.api.origin}</Text>
    {!account ? <Button title="Load account details" disabled={busy} onPress={refresh}/> : <>
      {panel === 'summary' && <>
        <Text style={styles.note}>{controller.api.origin}</Text>
        <Button title={`Active sessions (${account.sessions.length})`} disabled={busy} onPress={() => reset('sessions')}/>
        <Button title="Export personal data" disabled={busy} tone="quiet" onPress={() => {
          void controller.confirm(
            () => confirm('Share a private JSON copy?', 'Choose a trusted destination for your email, memberships, sign-in dates and retained activity.'),
            () => controller.accountAction(api => api.exportAccount(account), data => {
              void Share.share({title: 'LumenSight account', message: data}).catch(() =>
                setMessage('Sharing failed. Retry or save the full JSON file in Desktop → Account details.'));
            }),
          );
        }}/>
        {account.households.map(h => <View key={h.id}>
          <Text style={styles.label}>{h.name} · {h.role}</Text>
          {h.role === 'owner' && <Button title={`Invite Owner to ${h.name}`} tone="quiet" disabled={busy}
            onPress={() => { choose(h.id); reset('invite'); }}/>}
        </View>)}
        <Button title="Accept invitation" tone="quiet" disabled={busy} onPress={() => reset('accept')}/>
        <Button title="Review account deletion" tone="danger" disabled={busy} onPress={() => reset('delete')}/>
      </>}
      {panel === 'sessions' && <>
        <Text style={styles.title}>Active sessions</Text>
        <Text style={styles.note}>Each client reports its own type. Sign out any session you don’t recognize.</Text>
        {account.sessions.map(s => <View key={s.id}>
          <Text style={styles.label}>{s.current ? 'This phone · ' : ''}{s.client}</Text>
          <Text style={styles.note}>Signed in {new Date(s.createdAt).toLocaleString()} · Expires {new Date(s.expiresAt).toLocaleString()}</Text>
          {!s.current && <Button title={`Sign out ${s.client} session`} tone="danger" disabled={busy} onPress={() => {
            void controller.confirm(
              () => confirm('Sign out this session?', s.client + ' · ' + new Date(s.createdAt).toLocaleString()),
              () => controller.accountAction(async api => {
                await api.revokeSession(s.id);
                return api.account();
              }, setAccount),
            );
          }}/>}
        </View>)}
      </>}
      {panel === 'invite' && target?.role === 'owner' && <>
        <Text style={styles.title}>{target.name}</Text>
        {invitation ? <>
          <Text style={styles.note}>Share privately. This code can be used once in the next seven days.</Text>
          <Text style={styles.highlight} selectable>{invitation}</Text>
        </> : <>
          <Field label="New Owner email" value={email} onChange={setEmail}/>
          <Button title="Create Owner invitation" disabled={busy || !email.trim()} onPress={() => {
            void controller.confirm(
              () => confirm('Give full Owner access?', email + ' will control every property in ' + target.name + ' after acceptance.'),
              () => controller.accountAction(api => api.inviteOwner(target.id, email), setInvitation),
            );
          }}/>
        </>}
      </>}
      {panel === 'accept' && <>
        <Field label="One-time invitation" value={code} onChange={setCode} secret/>
        <Button title="Join household" disabled={busy || !code.trim()} onPress={() => {
          void controller.confirm(
            () => confirm('Accept this invitation?', 'This includes Owner responsibilities if offered.'),
            () => controller.accountAction(async api => {
              await api.acceptInvitation(code);
              return api.account();
            }, value => { reset(); setAccount(value); setMessage('Invitation accepted. Refresh properties to see your access.'); }),
          );
        }}/>
      </>}
      {panel === 'delete' && <>
        <Text style={styles.title}>Review account deletion</Text>
        <Text style={styles.note}>All sessions and invitations end. Export your data first. Local files, pairings and saved passes stay on their devices.</Text>
        {account.households.map(h => <View key={h.id}>
          <Text style={styles.label}>{h.name}</Text>
          <Text style={styles.highlight}>{householdImpact(h)}</Text>
          {h.properties.map(p => <Text key={p.id} style={styles.note}>{p.name}{p.paired ? ' · controller paired' : ''}</Text>)}
        </View>)}
        {!deletionBlocked(account) && <>
          <Field label="Type your account email" value={email} onChange={setEmail}/>
          <Field label="Current password" value={password} onChange={setPassword} secret/>
          <Field label="Authenticator or recovery code" value={code} onChange={setCode} secret/>
          <Button title="Delete account permanently" tone="danger"
            disabled={busy || email.trim().toLowerCase() !== account.email || !password || !code.trim()}
            onPress={() => {
              void controller.confirm(
                () => confirm('Permanently delete ' + account.email + '?',
                  'This removes your account and the listed private households. This cannot be undone.'),
                () => {
                  setPassword('');
                  setCode('');
                  return controller.deleteAccount(account.review, email, password, code);
                },
              );
            }}/>
        </>}
      </>}
      {message && <Text style={styles.highlight} accessibilityLiveRegion="polite">{message}</Text>}
      {panel !== 'summary' && <Button title="Back to account" tone="quiet" disabled={busy} onPress={() => reset()}/>}
      <Button title="Refresh account" tone="quiet" disabled={busy} onPress={refresh}/>
    </>}
  </View>;
}
