import React, {useEffect, useState} from 'react';
import {Text, View} from 'react-native';
import type {Controller} from './controller';
import type {Mapping} from './mapping';
import {SavedPassList} from './SavedPassList';
import {Button, confirm, styles} from './ui';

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
  return <SavedPassList
    passes={passes}
    header={<View>
      <Text style={styles.title} accessibilityRole="header">Saved mapping passes</Text>
      <Text style={styles.label}>
        Local copies from every property and coordinator. To recover a pass, sign in as an Owner or Manager
        and open Map in the original property.
      </Text>
      <Button title="Back to Settings" tone="quiet" disabled={busy} onPress={close}/>
      {!!message && <Text style={styles.highlight} accessibilityLiveRegion="polite">{message}</Text>}
      {!mapping.canDiscardSavedPass && <Text style={styles.note}>Wait for mapping to finish before removing a copy.</Text>}
    </View>}
    empty={<View>
      <Text style={styles.label} accessibilityLiveRegion="polite">{warning}</Text>
      {status === 'unavailable' && <Button title="Retry storage check" onPress={retry}/>}
    </View>}
    renderPass={(item, focusProperty) => {
      const title = item.state === 'interrupted' ? 'Interrupted' : 'Finished';
      const details = `${item.home_id} · ${new Date(item.created_at).toLocaleString()}`;
      const coordinator = item.coordinator ?? 'Original coordinator';
      return <View style={styles.card}>
        <Text style={styles.kicker}>{title}</Text>
        <Text style={styles.label} accessibilityRole="header" selectable>{details}</Text>
        <Text style={styles.note} selectable>{coordinator}</Text>
        <Text style={styles.note} selectable>Pass {item.capture_id}</Text>
        <Text style={styles.label}>
          {item.next_sequence - item.pending_frames} acknowledged · {item.pending_frames} pending · {item.next_sequence} captured
        </Text>
        <Text style={styles.note}>{!item.next_sequence ? 'No recorded frames to upload.' :
          item.state === 'interrupted' ? 'Choose Finish and upload in Map to submit this recording.' :
          item.pending_frames ? 'Reconnect to the property network to resume this upload.' :
            'Check Map for the controller’s final result.'}</Text>
        {focusProperty && <Button title="This property only" tone="quiet"
          accessibilityLabel={'Show passes for ' + item.home_id + ' on ' + coordinator} onPress={focusProperty}/>}
        <Button title="Discard from phone" tone="danger" disabled={busy || !mapping.canDiscardSavedPass}
          onPress={() => {
            setMessage('');
            const unsent = item.pending_frames + (item.pending_frames === 1 ? ' unsent frame' : ' unsent frames');
            void controller.confirm(() => confirm('Discard this local copy?',
              `${details} · ${coordinator}\nPass ${item.capture_id}\nDelete this pass and its ${unsent} permanently? This cannot remove frames already accepted by the controller.`),
              () => controller.discardSavedPass(item, setMessage));
          }}/>
      </View>;
    }}
  />;
}
