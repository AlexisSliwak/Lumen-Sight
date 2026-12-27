import React, {useState} from 'react';
import {FlatList, Text, View} from 'react-native';
import {matchWords} from '../../shared/live-status';
import type {Mapping} from './mapping';
import type {PassSummary} from './spool';
import {Button, SearchField, styles} from './ui';

type Property = Pick<PassSummary, 'home_id' | 'coordinator'>;
function sameProperty(left: Property, right: Property) {
  return left.home_id === right.home_id && left.coordinator === right.coordinator;
}

type Filter = {
  title: string; label: string; matches: (pass: PassSummary) => boolean;
};

export function SavedPassList({passes, review, header, pairing, empty, renderPass}: {
  passes: PassSummary[];
  review?: Pick<Mapping, 'previews' | 'uploadProblems'>;
  header: React.ReactElement;
  pairing?: React.ReactElement;
  empty?: React.ReactElement;
  renderPass: (pass: PassSummary, focusProperty?: () => void) => React.ReactElement;
}) {
  const [term, setTerm] = useState('');
  const [filter, setFilter] = useState('');
  const [property, setProperty] = useState<Property>();
  const [pairingOnly, showPairing] = useState(false);
  const scoped = property ? passes.filter(pass => sameProperty(pass, property)) : passes;
  const first = passes[0];
  const multipleProperties = !review && !property && first && passes.some(pass => !sameProperty(pass,first));
  const filters: Filter[] = [
    {title:'Interrupted', label:'Show interrupted only', matches:p => p.state === 'interrupted'},
    {title:'Unsent', label:'Show unsent only', matches:p => p.pending_frames > 0},
  ];
  if (review) {
    filters.push(
      {title:'Upload issues', label:'Show upload issues only', matches:p => review.uploadProblems.has(p.capture_id)},
      {title:'Awaiting result', label:'Show awaiting result only', matches:p => p.state === 'finished' &&
        p.next_sequence > 0 && !p.pending_frames && !review.previews.has(p.capture_id)},
      {title:'For review', label:'Show ready to review only', matches:p => review.previews.has(p.capture_id)},
    );
  } else {
    filters.push({title:'Acknowledged', label:'Show acknowledged only',
      matches:p => p.next_sequence > 0 && !p.pending_frames});
  }
  const selected = filters.find(choice => choice.title === filter);
  const match = term.trim() ? matchWords(term) : undefined;
  const visible = !selected && !match ? scoped : scoped.filter(pass => {
    if (selected && !selected.matches(pass)) return false;
    if (!match) return true;
    const when = new Date(pass.created_at);
    return match([pass.capture_id, pass.home_id, pass.coordinator ?? 'Original coordinator', pass.state,
      when.toLocaleString(), when.toLocaleDateString(), review?.uploadProblems.get(pass.capture_id)].join(' '));
  });
  const pending = visible.reduce((total, pass) => total + pass.pending_frames, 0);
  const filtering = !!term || !!property || !!selected;

  return <FlatList
    data={pairingOnly ? [] : visible}
    keyExtractor={pass => pass.capture_id}
    keyboardShouldPersistTaps="handled"
    keyboardDismissMode="on-drag"
    initialNumToRender={4}
    contentContainerStyle={styles.content}
    ListHeaderComponent={<View style={{gap:14}}>
      {header}
      {pairing && (passes.length > 1 || pairingOnly) &&
        <Button title={pairingOnly ? 'Back to saved passes' : 'Go to local pairing'} tone="quiet"
          onPress={() => showPairing(!pairingOnly)}/>}
      {!pairingOnly && passes.length > 0 && (!review || passes.length > 1 || filtering) && <View>
        {review && <Text style={styles.title} accessibilityRole="header">Saved passes</Text>}
        {property && <>
          <Text style={styles.label}>{property.home_id} · {property.coordinator ?? 'Original coordinator'}</Text>
          <Button title="Show all properties" tone="quiet" onPress={() => setProperty(undefined)}/>
        </>}
        {(passes.length > 1 || !!term) && <SearchField
          label={review ? 'Search property passes' : 'Search saved passes'} value={term} onChange={setTerm}
          placeholder={review ? 'Pass ID, date or upload issue' : 'Property ID, pass ID, date or coordinator'}/>}
        <View style={styles.row}>
          {filters.map(choice => {
            const count = scoped.reduce((sum, pass) => choice.matches(pass) ? sum + 1 : sum, 0);
            if (choice !== selected && (!count || (count === scoped.length && choice.title !== 'Interrupted'))) return null;
            return <Button key={choice.title} title={choice.title + ' · ' + count} accessibilityLabel={choice.label}
              selected={choice === selected} tone={choice === selected ? 'primary' : 'quiet'}
              onPress={() => setFilter(choice === selected ? '' : choice.title)}/>;
          })}
          {selected && <Button title="Show all passes" tone="quiet" onPress={() => setFilter('')}/>}
        </View>
        <Text style={styles.label} accessibilityLiveRegion="polite">
          {visible.length + ' of ' + passes.length + (passes.length === 1 ? ' pass' : ' passes') +
            ' · ' + pending + (pending === 1 ? ' pending frame' : ' pending frames')}
        </Text>
        {review && filtering && <Text style={styles.note}>Filters change the list only. The upload queue still covers this property.</Text>}
      </View>}
    </View>}
    ListEmptyComponent={pairingOnly ? undefined : passes.length ? <View>
      <Text style={styles.label} accessibilityLiveRegion="polite">No matching saved passes.</Text>
      <Button title="Reset pass filters" tone="quiet" onPress={() => {
        setTerm(''); setFilter(''); setProperty(undefined);
      }}/>
    </View> : empty}
    ListFooterComponent={pairing}
    renderItem={({item}) => renderPass(item, multipleProperties
      ? () => setProperty({home_id:item.home_id, coordinator:item.coordinator}) : undefined)}
  />;
}
