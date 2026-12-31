import React, {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {Linking, Platform, ScrollView, Share, Switch, Text, TextInput, View} from 'react-native';
import {
  channelName, defaults, deviceNotice, exportPreferences, importPreferences, maximumPreferenceBytes, updatePrompt,
  type DeviceObservation, type Preferences,
} from '../../shared/preferences';
import {feedbackDraft, feedbackUrl, releasesUrl, runningChannel, runningNotes} from '../../shared/releases';
import type {State} from './controller';
import {captureMinimum} from './mapping-contract';
import {directAndroid, mobileVersion, PhoneSettings, storeBuild} from './preferences';
import {Button, confirm, styles} from './ui';

const running = runningChannel(mobileVersion);
const delivery = Platform.OS === 'ios' ? 'ios' : 'android';

export function PhoneNotice({state, settings, viewUpdate}: {
  state: State; settings: PhoneSettings; viewUpdate: () => void;
}) {
  const {value, askForUpdates, busy, error, notification} = useSyncExternalStore(settings.subscribe, settings.getSnapshot);
  const [notice, setNotice] = useState('');
  const last = useRef<DeviceObservation | null>(null);
  const home = state.runtime?.homeId;
  const online = state.live === 'Live' && !!state.runtime?.edge.online;
  const applied = state.runtime?.applied;
  const rejected = state.runtime?.lifecycleStatus === 'rejected';
  const paused = state.live === 'Paused in background';
  useEffect(() => {
    const next = {home, online, applied, rejected};
    const message = !paused && last.current ? deviceNotice(last.current, next, value) : '';
    last.current = paused ? null : next;
    setNotice(message);
    if (message) {
      const timer = setTimeout(() => setNotice(''), 7000);
      return () => clearTimeout(timer);
    }
  }, [home, online, applied, rejected, paused, value]);
  return <>
    {!!notice && <Text style={styles.status} accessibilityLiveRegion="polite">{notice}</Text>}
    {askForUpdates && <ScrollView style={styles.updateArea} contentContainerStyle={styles.updateBanner} keyboardShouldPersistTaps="handled">
      <Text style={styles.updateTitle} accessibilityRole="header">{updatePrompt.title}</Text>
      <Text style={styles.note}>{updatePrompt.detail}</Text>
      {!!error && <Text style={styles.highlight} accessibilityRole="alert">{error}</Text>}
      <View style={styles.row}>
        <Button title="No thanks" tone="quiet" disabled={busy} onPress={() => { void settings.save({...value, automaticChecks: false}); }}/>
        <Button title="Enable checks" disabled={busy} onPress={() => { void settings.save({...value, automaticChecks: true}); }}/>
      </View>
    </ScrollView>}
    {!!notification && <ScrollView style={styles.updateArea} contentContainerStyle={styles.updateBanner} keyboardShouldPersistTaps="handled">
      <Text style={styles.updateTitle} accessibilityLiveRegion="polite">{notification}</Text>
      <View style={styles.row}>
        <Button title="View update" disabled={state.busy} onPress={viewUpdate}/>
        <Button title="Dismiss" tone="quiet" onPress={() => settings.dismiss()}/>
      </View>
    </ScrollView>}
  </>;
}

type Toggle = 'automaticChecks' | 'updateNotifications' | 'connectionNotifications' | 'automationNotifications';

function preferenceReview(current: Preferences, next: Preferences, reset: boolean) {
  const change = (before: string, after: string) => before === after ? before : before + ' → ' + after;
  const alert = (key: 'updateNotifications' | 'connectionNotifications' | 'automationNotifications') =>
    change(current[key] ? 'On' : 'Off', next[key] ? 'On' : 'Off');
  return [
    'Channel · ' + change(channelName(current.channel), channelName(next.channel)),
    'New versions · ' + alert('updateNotifications'),
    'Controller connection · ' + alert('connectionNotifications'),
    'Automation changes · ' + alert('automationNotifications'),
    reset ? 'Automatic GitHub checks off.' : 'Automatic checks on this phone stay unchanged.',
    'Your account, coordinator, pairings and saved passes stay on this phone.',
  ].join('\n');
}

export function SettingsPanel({settings, updateOnly, mappingBusy}: {
  settings: PhoneSettings; updateOnly: boolean; mappingBusy: boolean;
}) {
  const {value, busy, checking, checkedAt, update, error, warning, canRetrySave, apkPhase, delivery: updateStatus} =
    useSyncExternalStore(settings.subscribe, settings.getSnapshot);
  const [paste, setPaste] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [help, showHelp] = useState(false);
  const [notes, showNotes] = useState(false);
  const [linkError, setLinkError] = useState('');
  const channel = channelName(value.channel);
  const store = update?.store;
  const transferring = apkPhase === 'downloading' || apkPhase === 'installing' || apkPhase === 'pending';
  const locked = busy || !!warning || transferring;
  const download = update?.url;
  const storeTitle = delivery === 'android' ? 'Google Play' : value.channel === 'stable' ? 'App Store' : 'TestFlight';
  const open = (url: string) => {
    setLinkError('');
    void Linking.openURL(url).catch(() => setLinkError('Could not open the browser. Copy this address and try again.\n' + url));
  };
  const toggle = (label: string, key: Toggle) => <View style={styles.row}>
    <Text style={[styles.label, styles.fill]}>{label}</Text>
    <Switch accessibilityLabel={label} value={value[key]} disabled={locked}
      trackColor={{true: '#73c8aa', false: '#506966'}}
      onValueChange={enabled => { void settings.save({...value, [key]: enabled}, key === 'automaticChecks'); }}/>
  </View>;
  const replace = async (source: string | null) => {
    setMessage('');
    let next: Preferences;
    try { next = source === null ? defaults : importPreferences(source); }
    catch {
      setMessage('Paste the complete, unedited JSON from a LumenSight preferences export.');
      return;
    }
    if (!await confirm(source === null ? 'Restore default preferences?' : 'Replace preferences?',
      preferenceReview(value, next, source === null))) return;
    if (await (source === null ? settings.restoreDefaults() : settings.save(next, false))) {
      setPaste(null);
      setMessage(source === null ? 'Default preferences restored.' : 'Preferences imported.');
    }
  };
  const updates = (
    <View style={styles.card}>
      <Text style={styles.kicker}>UPDATES</Text>
      <Text style={styles.title} selectable>LumenSight · v{mobileVersion}</Text>
      <Text style={styles.label}>Running {channelName(running)}</Text>
      <Button title={notes ? 'Hide release notes' : 'What’s new in v' + mobileVersion}
        tone="quiet" onPress={() => showNotes(!notes)}/>
      {notes && <Text style={styles.label} selectable>{runningNotes}</Text>}
      <View style={styles.row}>
        {(['stable', 'nightly'] as const).map(c => <Button key={c} title={channelName(c)}
          tone={value.channel === c ? 'primary' : 'quiet'} selected={value.channel === c}
          disabled={locked} onPress={() => { if (value.channel !== c) void settings.save({...value, channel: c}, false); }}/>)}
      </View>
      {running !== value.channel && <Text style={styles.highlight}>Switch pending · Check for a compatible {channel} build.</Text>}
      <Text style={styles.note}>{value.channel === 'nightly' ? 'Nightly contains early changes and may be less reliable.' :
        'Stable is recommended for everyday use.'} Checks contact GitHub without your account credentials.</Text>
      {toggle('Check at launch and daily while open', 'automaticChecks')}
      <Button title={checking ? 'Checking…' : 'Check for updates'} disabled={busy || checking || transferring} onPress={() => { void settings.check(); }}/>
      {!!updateStatus && <Text style={styles.note} accessibilityLiveRegion="polite">{updateStatus}</Text>}
      {apkPhase === 'pending' && <Button title="Check installation" tone="quiet"
        onPress={() => { void settings.checkInstallation(); }}/>}
      {checkedAt !== null && <Text style={styles.note}>Last successful check · {new Date(checkedAt).toLocaleString()}</Text>}
      {!!error && <Text style={styles.highlight} accessibilityRole="alert">{error}</Text>}
      {canRetrySave && <Button title="Retry saving preferences" tone="quiet" disabled={busy}
        onPress={() => { void settings.retrySave(); }}/>}
      {update && <View>
        <Text style={styles.label} accessibilityLiveRegion="polite">{update.state === 'current' ? 'Up to date' :
          update.state === 'ahead' ? 'This build is newer' : update.state === 'blocked' ? 'Update blocked' : 'Available'} · {update.version}</Text>
        {!!update.blockedReason && <Text style={styles.highlight} accessibilityRole="alert">{update.blockedReason}</Text>}
        <Text style={styles.label} selectable>{update.notes}</Text>
        {update.state === 'available' && store && <>
          <Text style={styles.note}>Your store controls availability. Keep this app installed to preserve saved passes.</Text>
          {mappingBusy && <Text style={styles.highlight}>Wait for capture and uploads to finish before opening the store.</Text>}
          <Button title={'Open ' + storeTitle} disabled={mappingBusy} onPress={() => open(store)}/>
        </>}
        {update.apk && <>
          <Text style={styles.note}>Android will ask before replacing this app. Your settings and saved passes stay on this phone.</Text>
          {mappingBusy && <Text style={styles.highlight}>Finish mapping and uploads before updating.</Text>}
          {apkPhase === 'idle' && <Button title={'Download update · ' + Math.ceil(update.bytes / 1048576) + ' MB'}
            disabled={locked || checking || mappingBusy} onPress={() => { void settings.updateAndroid('download', mappingBusy); }}/>}
          {apkPhase === 'downloading' && <Button title="Cancel download" tone="quiet" onPress={() => settings.cancelDownload()}/>}
          {apkPhase === 'permission' && <Button title="Review Android permission" tone="quiet" disabled={mappingBusy || checking}
            onPress={() => { void settings.updateAndroid('permission', mappingBusy); }}/>}
          {(apkPhase === 'ready' || apkPhase === 'permission') && <>
            <Button title="Install update" disabled={locked || checking || mappingBusy}
              onPress={() => { void settings.updateAndroid('install', mappingBusy); }}/>
            <Button title="Later" tone="quiet" onPress={() => settings.postpone()}/>
          </>}
        </>}
        {!store && !update.apk && download && <>
          <Text style={styles.note}>Build this source on a computer with the mobile instructions in docs/mobile.md. Verify the archive first.</Text>
          <Text style={styles.note} selectable>SHA-256 · {update.sha256}</Text>
          <Button title="Download phone source" onPress={() => open(download)}/>
        </>}
      </View>}
      {!storeBuild(delivery) && !directAndroid && <Text style={styles.note}>This build uses source releases. A signed store update is unavailable.</Text>}
      {!storeBuild(delivery) && !directAndroid && <Button title="GitHub Releases" tone="quiet" onPress={() => open(releasesUrl)}/>}
    </View>
  );
  const linkFailure = !!linkError && <Text style={styles.highlight} selectable accessibilityRole="alert">{linkError}</Text>;
  if (updateOnly) return <>{updates}{linkFailure}</>;
  return <>
    {updates}
    <View style={styles.card}>
      <Text style={styles.kicker}>IN-APP ALERTS</Text>
      {toggle('New versions', 'updateNotifications')}
      {toggle('Controller connection', 'connectionNotifications')}
      {toggle('Automation changes', 'automationNotifications')}
      <Text style={styles.note}>Device state and errors stay visible even when alerts are off.</Text>
    </View>
    <View style={styles.card}>
      <Text style={styles.kicker}>PREFERENCES</Text>
      <Text style={styles.note}>Copy settings between devices. The export excludes your account and property data.</Text>
      <Text style={styles.note}>Importing keeps this phone’s permission for automatic checks.</Text>
      {!!warning && <>
        <Text style={styles.highlight} accessibilityRole="alert">{warning}</Text>
        <Button title="Retry loading preferences" tone="quiet" disabled={busy} onPress={() => { void settings.initialize(); }}/>
      </>}
      <Button title="Export preferences" tone="quiet" disabled={locked} onPress={() => {
        setMessage('');
        void Share.share({message: exportPreferences(value)}).catch(() => setMessage('Sharing failed. Try a different destination.'));
      }}/>
      {paste === null ? <Button title="Import preferences" tone="quiet" disabled={locked}
        onPress={() => { setMessage(''); setPaste(''); }}/> : <>
        <Text style={styles.label}>Paste preferences JSON</Text>
        <TextInput accessibilityLabel="Preferences JSON" multiline value={paste} editable={!busy}
          maxLength={maximumPreferenceBytes + 1} autoCapitalize="none" autoCorrect={false}
          onChangeText={setPaste} style={[styles.input, styles.paste]}/>
        <Button title="Review import" disabled={locked || !paste.trim()} onPress={() => { void replace(paste); }}/>
        <Button title="Cancel import" tone="quiet" onPress={() => { setPaste(null); setMessage(''); }}/>
      </>}
      <Button title="Restore default preferences" tone="danger" disabled={busy || transferring} onPress={() => { void replace(null); }}/>
      {!!message && <Text style={styles.highlight} accessibilityLiveRegion="polite">{message}</Text>}
    </View>
    <View style={styles.card}>
      <Text style={styles.kicker}>HELP & SUPPORT</Text>
      <Button title={help ? 'Close quick guide' : 'Open quick guide'} tone="quiet" onPress={() => showHelp(!help)}/>
      {help && <>
        <Text style={styles.label}>Connect to your property</Text>
        <Text style={styles.note}>Sign out before changing the HTTPS coordinator. Verify the address with your Owner and sign in with an authenticator or recovery code.</Text>
        <Text style={styles.label}>Watch readings on Home</Text>
        <Text style={styles.note}>Choose Pin to Home on a light, camera, section or zone. Tap a pinned reading to inspect it. Pins and count edits stay while the property is open. Use Count edits on Home to review corrections.</Text>
        <Text style={styles.label}>Review household access</Text>
        <Text style={styles.note}>Load account details in Settings to accept an invitation with the invited email. Check the household and all its properties before sharing.</Text>
        <Text style={styles.note}>Owners can invite a Viewer or Manager, hand off full Owner access, or choose Manage access to withdraw offers and remove members. Review Paired phones in Studio separately.</Text>
        <Text style={styles.label}>A light stays off</Text>
        <Text style={styles.note}>Check reported state and manual overrides first. In Home → Zone activity, find the zone and review its linked lights. Ask an Owner to check the sightline and camera calibration. Shadow mode never switches a light.</Text>
        <Text style={styles.label}>A camera needs attention</Text>
        <Text style={styles.note}>Open the warning on Home or select Cameras. Check the last reported issue, suggested next step and last frame time.</Text>
        <Text style={styles.label}>Finish a mapping pass</Text>
        <Text style={styles.note}>Use a phone with pose tracking. {captureMinimum} Check Recent pass results on Map after uploading.</Text>
        <Text style={styles.label}>Connection lost</Text>
        <Text style={styles.note}>Check your network, then refresh the property. Local automation can continue. Confirm reported state before retrying a command. On Map, check the last upload attempt for each pass. Keep saved passes until you know the result.</Text>
      </>}
      <Text style={styles.note}>Review your report on GitHub before submitting. Include no access codes, images or property details. For a private installation, contact its Owner.</Text>
      <Button title="Share support template" tone="quiet" onPress={() => {
        setLinkError('');
        void Share.share({message: feedbackDraft('support', mobileVersion, Platform.OS)}).catch(() =>
          setLinkError('Copy this template into a message to your Owner.\n' + feedbackDraft('support', mobileVersion, Platform.OS)));
      }}/>
      <Button title="Report a bug" tone="quiet" onPress={() => open(feedbackUrl('bug', mobileVersion, Platform.OS))}/>
      <Button title="Suggest an improvement" tone="quiet" onPress={() => open(feedbackUrl('idea', mobileVersion, Platform.OS))}/>
    </View>
    {linkFailure}
  </>;
}
