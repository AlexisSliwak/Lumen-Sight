import React from 'react';
import {Keyboard, Text, TextInput, View} from 'react-native';
import type {Controller} from './controller';
import type {SurveyMarker} from './mapping-contract';
import {Button, Field, styles} from './ui';

function coordinates(text: string) {
  const parts = text.trim().replace(/−/g, '-').split(/\s*,\s*|\s+/, 4);
  if (parts.length !== 3 || !parts.every(value =>
    /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(value) && Math.abs(Number(value)) <= 100_000)) return;
  const [x,y,z] = parts.map(Number);
  if (x === undefined || y === undefined || z === undefined) return;
  const point: SurveyMarker['position_m'] = [x,y,z];
  // Keep decimal input as written. Stringifying a small number can introduce an exponent.
  return {point, text: parts.join(' ')};
}

function PastePositions({text, setText, disabled, apply, cancel}: {
  text: string; setText: (text: string) => void; disabled: boolean;
  apply: (positions: string[]) => void; cancel: () => void;
}) {
  const rows = text.trim().split(/\r\n?|\n/, 4);
  const positions = rows.length === 3 ? rows.map(row => coordinates(row)?.text ?? '') : [];
  const invalid = positions.indexOf('');
  const issue = !positions.length ? 'Enter exactly three lines in order, A through C.' :
    invalid >= 0 ? 'Check position ' + 'ABC'[invalid] + '. Enter three numbers from −100000 to 100000.' : '';
  return <>
    <Text style={styles.label}>Paste one X Y Z position per line, in order A, B, C.</Text>
    <TextInput accessibilityLabel="Survey positions A, B and C" multiline autoCorrect={false}
      autoCapitalize="none" style={[styles.input,styles.paste]} editable={!disabled}
      value={text} onChangeText={setText} placeholder={'0 1.4 0\n2 1.4 0\n2 1.4 1'} placeholderTextColor="#9eb3b3"/>
    {!!text && !!issue && <Text style={styles.highlight} accessibilityLiveRegion="polite">{issue}</Text>}
    <Text style={styles.note}>These fill the fields for this pass. Mark each position separately at the lens location.</Text>
    <View style={styles.row}>
      <Button title="Use these positions" disabled={disabled || !!issue} onPress={() => {
        if (disabled || issue) return;
        Keyboard.dismiss();
        apply(positions);
      }}/>
      <Button title="Cancel paste" tone="quiet" onPress={cancel}/>
    </View>
  </>;
}

export function MappingSurvey({controller, revision, disabled}: {
  controller: Controller; revision: number; disabled: boolean;
}) {
  const mapping = controller.mapping;
  // Only the count of durably saved marks advances the draft, including after lost tracking.
  const index = mapping.surveyCount;
  const capture = mapping.active;
  const draft = mapping.surveyInput?.revision === revision ? mapping.surveyInput : undefined;
  const drafts = draft?.positions ?? ['','',''];
  const edit = (positions: readonly string[], paste?: string) =>
    mapping.editSurvey(capture, {revision, positions, paste});
  const text = drafts[index] ?? '';
  const point = coordinates(text)?.point;
  const issue = mapping.surveyIssue(revision, point) ??
    (text.trim() && !point ? 'Enter three numbers separated by spaces, each from −100000 to 100000.' : '');
  const locked = disabled || mapping.surveyWaiting;
  const canMark = !locked && !mapping.rgbOnly && mapping.tracked === true && !!point && !issue;
  return <View style={styles.card}>
    <Text style={styles.kicker}>SURVEY · WORLD {revision}</Text>
    <Text style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite">
      {index} of 3 positions marked
    </Text>
    {mapping.rgbOnly ? <Text style={styles.note}>Survey marks require pose tracking.</Text> :
      index === 3 ? <Text style={styles.note}>The controller checks C independently within 10 cm.</Text> :
      <Text style={styles.note}>
        Hold the rear lens at each surveyed mark until the count advances. Separate A and B by at least 1 m.
        Place C at least 0.5 m to the side of that line.
      </Text>}
    {draft?.paste !== undefined ? <PastePositions text={draft.paste} setText={value => edit(drafts,value)}
      disabled={locked} cancel={() => edit(drafts)} apply={positions => edit(positions)}/> : <>
      {!!issue && <Text style={styles.highlight} accessibilityLiveRegion="polite">{issue}</Text>}
      {index < 3 && <>
        <Field key={index} label="Camera X Y Z in metres" value={text} editable={!locked}
          onChange={value => edit(drafts.map((entry,i) => i === index ? value : entry))}
          placeholder="0 1.4 −2.5"/>
        <Text style={styles.note}>Y is lens height. {!mapping.rgbOnly && mapping.tracked !== true && 'Wait for steady tracking to mark.'}</Text>
        <Button title={mapping.surveyWaiting ? 'Waiting for next pose' : 'Mark position ' + 'ABC'[index]}
          disabled={!canMark} onPress={() => {
            if (!canMark || !point) return;
            Keyboard.dismiss();
            void controller.mark(point,revision);
          }}/>
        {!!drafts[index + 1] && <Text style={styles.note}>Next · {'ABC'[index + 1]} · {drafts[index + 1]}</Text>}
        {index === 0 && <Button title={drafts[1] ? 'Edit three positions' : 'Paste three positions'}
          tone="quiet" disabled={locked}
          onPress={() => edit(drafts, drafts[1] ? drafts.join('\n') : '')}/>}
      </>}
    </>}
  </View>;
}
