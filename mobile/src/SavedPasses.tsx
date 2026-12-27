import React, {useEffect, useState} from 'react';
import {FlatList, Text, View} from 'react-native';
import type {Controller} from './controller';
import type {Mapping} from './mapping';
import {Button, confirm, SearchField, styles} from './ui';

export function useSavedPasses(mapping: Mapping, enabled: boolean) {
  const [status, setStatus] = useState<'loading' | 'available' | 'unavailable'>('loading');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void mapping.loadSavedPasses().then(() => {
      if (current) setStatus('available');
    }, () => {
      if (current) setStatus('unavailable');
    });
    return () => { current = false; };
  }, [enabled, mapping, attempt]);
  const passes = enabled && status === 'available' ? mapping.savedPasses : [];
  const count = passes.length;
  const warning = status === 'loading' ? 'Checking saved passes…' :
    status === 'unavailable' ? 'Could not check saved passes. Encrypted frames may remain on this phone.' :
    count ? `${count} saved ${count === 1 ? 'pass' : 'passes'} will remain on this phone. You may lose permission to upload.` :
      'No saved passes on this phone.';
  return {passes, status, warning, retry: () => { setStatus('loading'); retry(n => n + 1); }};
}

export function SavedPasses({controller, busy, close}: {
  controller: Controller; busy: boolean; close: () => void;
}) {
  const mapping = controller.mapping;
  const {passes, status, warning, retry} = useSavedPasses(mapping, true);
  const [message, setMessage] = useState('');
  const [term, setTerm] = useState('');
  const [interrupted, showInterrupted] = useState(false);
  const query = term.trim().toLowerCase();
  const visible = passes.filter(pass => (!interrupted || pass.state === 'interrupted') &&
    (!query || pass.home_id.toLowerCase().includes(query) || pass.capture_id.toLowerCase().includes(query) ||
      (pass.coordinator ?? 'Original coordinator').toLowerCase().includes(query)));
  const pending = visible.reduce((total, pass) => total + pass.pending_frames, 0);
  return <FlatList
    data={visible}
    keyExtractor={pass => pass.capture_id}
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View>
      <Text style={styles.title} accessibilityRole="header">Saved mapping passes</Text>
      <Text style={styles.label}>
        Local copies from every property and coordinator. To upload, sign in and open Map in the original property.
      </Text>
      <Button title="Back to Settings" tone="quiet" disabled={busy} onPress={close}/>
      {passes.length > 0 && <>
        {(passes.length > 1 || !!term) && <SearchField label="Search saved passes"
          placeholder="Property ID, pass ID or coordinator" value={term} onChange={setTerm}/>}
        {(interrupted || passes.some(pass => pass.state === 'interrupted')) &&
          <Button title={interrupted ? 'Show all passes' : 'Show interrupted only'} selected={interrupted}
            tone="quiet" onPress={() => showInterrupted(!interrupted)}/>}
        <Text style={styles.label} accessibilityLiveRegion="polite">
          {`${visible.length} of ${passes.length} ${passes.length === 1 ? 'pass' : 'passes'} · ${pending} pending ${pending === 1 ? 'frame' : 'frames'}`}
        </Text>
      </>}
      {!!message && <Text style={styles.highlight} accessibilityLiveRegion="polite">{message}</Text>}
      {!mapping.canDiscardSavedPass && <Text style={styles.note}>Wait for mapping to finish before removing a copy.</Text>}
    </View>}
    ListEmptyComponent={<View>
      <Text style={styles.label} accessibilityLiveRegion="polite">{passes.length ? 'No matching saved passes.' : warning}</Text>
      {status === 'unavailable' && <Button title="Retry storage check" onPress={retry}/>}
    </View>}
    renderItem={({item}) => {
      const title = item.state === 'interrupted' ? 'Interrupted' : 'Finished';
      const details = `${item.home_id} · ${new Date(item.created_at).toLocaleString()}`;
      const coordinator = item.coordinator ?? 'Original coordinator';
      return <View style={styles.card}>
        <Text style={styles.kicker}>{title}</Text>
        <Text style={styles.label}>{details}</Text>
        <Text style={styles.note}>{coordinator}</Text>
        <Text style={styles.note} selectable>Pass {item.capture_id}</Text>
        <Text style={styles.label}>{item.pending_frames} pending · {item.next_sequence} captured</Text>
        <Button title="Discard from phone" tone="danger" disabled={busy || !mapping.canDiscardSavedPass}
          onPress={() => {
            setMessage('');
            void controller.confirm(() => confirm('Discard this local copy?',
              `${details} · ${coordinator}\nPass ${item.capture_id}\nDelete this pass and its ${item.pending_frames} unsent frames permanently? This cannot remove frames already accepted by the controller.`),
              () => controller.discardSavedPass(item, setMessage));
          }}/>
      </View>;
    }}
  />;
}
