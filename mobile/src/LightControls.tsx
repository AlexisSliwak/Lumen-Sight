import React, {useState} from 'react';
import {Text, View} from 'react-native';
import {returnChoices, returnDescription, returnLabels, reviewedOverrides, sameOverrides,
  type AutoReturn} from '../../shared/light-overrides';
import {retirementProblem, type Controller} from './controller';
import type {Runtime} from './models';
import {Button, confirm, styles} from './ui';

type Light = Runtime['lights'][number];
type Controls = {controller: Controller; disabled: boolean};

export function ResumeOverrides({controller, runtime, name, disabled}: Controls & {runtime: Runtime; name: string}) {
  const overrides = reviewedOverrides(runtime.lights);
  if (!overrides.length) return null;
  return <Button title={`Resume all · ${overrides.length}`} tone="quiet"
    disabled={disabled || !runtime.edge.id}
    onPress={() => {
      const list = runtime.lights.filter(light => light.mode !== 'auto').map(light =>
        `${light.name} (${light.entity ?? light.id}) · ${light.mode.replace(/_/g, ' ')} · ${returnDescription(light.overrideUntil)}`);
      void controller.confirm(
        () => confirm('Resume all in ' + name + '?',
          'Return all overridden lights to Auto, including those hidden by filters. Assigned zones can request light again.\n\n' +
          list.join('\n')),
        () => controller.command('resumeAll', '', {}), false,
        current => !!current && sameOverrides(overrides, reviewedOverrides(current.lights)),
      );
    }}/>;
}

export function RetireSelection({controller, item, disabled, runtime, home}: Controls & {
  item: Light; runtime: Runtime; home: string;
}) {
  const issue = retirementProblem(runtime, item);
  if (issue) return <Text style={styles.note}>{issue}</Text>;
  return <Button title="Retire selection" tone="danger" disabled={disabled}
    accessibilityLabel={`Retire ${item.name} · ${item.entity}`}
    onPress={() => {
      void controller.confirm(
        () => confirm('Retire ' + item.name + '?',
          `Remove ${item.entity} from ${home}? This leaves the Home Assistant device unchanged. You can select it again in Studio.`),
        () => controller.command('retire', item.id, {}), false,
        current => !!current && current.lights.some(light => light.id === item.id &&
          light.entity === item.entity && light.name === item.name && !retirementProblem(current, light)),
      );
    }}/>;
}

export function LightControls({controller, item, disabled}: Controls & {item: Light}) {
  const [duration, choose] = useState<AutoReturn>('manual');
  const [picker, open] = useState<'force' | 'switch'>();
  const wall = item.wallSwitchReturn ?? 'manual';
  const target = item.name + ' · ' + (item.entity ?? item.id);
  const durationLabel = 'Force duration · ' + returnLabels[duration];
  const wallLabel = 'Wall switch · ' + returnLabels[wall];
  const locked = disabled || item.managed === false;
  const current = (value: Runtime | null) => value?.lights.some(light => light.id === item.id &&
    light.entity === item.entity && light.name === item.name && light.managed === item.managed &&
    light.mode === item.mode && light.overrideId === item.overrideId) === true;
  const select = (policy: AutoReturn) => {
    open(undefined);
    if (picker === 'force') {
      choose(policy);
    } else if (policy !== wall) {
      void controller.confirm(
        () => confirm('Wall switch for ' + target + '?',
          returnLabels[policy] + '. Applies to future switch changes only. The current override stays in place.'),
        () => controller.command('wallSwitch', item.id, {return_to_auto: policy}), false, current,
      );
    }
  };
  const choices = picker && <View>
    <Text style={styles.label}>{picker === 'force' ? 'Choose a duration for this force' : 'After future wall-switch changes'}</Text>
    <View style={styles.row}>
      {returnChoices(item.managed === true, item.zones.length > 0).map(policy =>
        <Button key={policy} title={returnLabels[policy]} disabled={locked} tone="quiet"
          accessibilityLabel={(picker === 'force' ? 'Set force duration to ' : 'Set wall switch to ') +
            returnLabels[policy] + ' for ' + target}
          selected={policy === (picker === 'force' ? duration : wall)} onPress={() => select(policy)}/>)}
    </View>
    {item.zones.length > 0 && <Text style={styles.note}>Every assigned room must be confirmed empty by a fresh reading.</Text>}
  </View>;
  return <>
    <Button title={durationLabel} accessibilityLabel={durationLabel + ' for ' + target} tone="quiet" disabled={locked}
      onPress={() => open(picker === 'force' ? undefined : 'force')}/>
    {picker === 'force' && choices}
    <View style={styles.row}>
      {[
        {label: 'Resume Auto', mode: 'auto'},
        {label: 'Force On', mode: 'forced_on'},
        {label: 'Force Off', mode: 'forced_off'},
      ].map(({mode, label}) => (
        <Button key={mode} title={label} accessibilityLabel={label + ' for ' + target}
          disabled={mode === 'auto' && item.mode !== 'auto' ? disabled : locked}
          tone={item.mode === mode ? 'primary' : 'quiet'}
          onPress={() => {
            const temporary = mode !== 'auto' && duration !== 'manual';
            void controller.confirm(
              () => confirm(label + ' for ' + item.name + '?',
                (item.entity ?? item.id) + ' · ' + (mode === 'auto'
                  ? item.managed === false ? 'Clear the override. This fixture stays unmanaged.'
                    : 'Clear the override and let automation control this fixture.'
                  : returnLabels[duration] + '. This can switch the fixture immediately. Choose Resume Auto to release it early.')),
              () => controller.command('mode', item.id, {mode, ...(temporary && {return_to_auto: duration})},
                () => { choose('manual'); open(undefined); }), false, current,
            );
          }}/>
      ))}
    </View>
    <Button title={wallLabel} accessibilityLabel={wallLabel + ' for ' + target} tone="quiet" disabled={locked}
      onPress={() => open(picker === 'switch' ? undefined : 'switch')}/>
    {picker === 'switch' && choices}
  </>;
}
