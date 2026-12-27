import React, {memo, useState} from 'react';
import {Text, View} from 'react-native';
import type {CapturePreview} from './mapping-contract';
import {Button, styles} from './ui';

const planes = [
  {name:'Top', across:0, down:2, axes:'X right · Z down'},
  {name:'Front', across:0, down:1, axes:'X right · Y up'},
  {name:'Side', across:2, down:1, axes:'Z right · Y up'},
] as const;

function plotSamples(points: CapturePreview['points']) {
  const limit = 128;
  if (points.length <= limit) return points;
  // Keep all six extrema visible when thinning the controller's sample for the phone.
  const keep = new Set<number>();
  for (const axis of [0,1,2] as const) {
    const values = points.map(point => point[axis]);
    keep.add(values.indexOf(Math.min(...values)));
    keep.add(values.indexOf(Math.max(...values)));
  }
  for (let i = 0; i < limit && keep.size < limit; i++)
    keep.add(Math.floor(i * points.length / limit));
  return points.filter((_,index) => keep.has(index));
}

export const MappingPreview = memo(function MappingPreview({preview, captured}: {
  preview: CapturePreview; captured: number;
}) {
  const [plane, select] = useState<(typeof planes)[number]>(planes[0]);
  const points = plotSamples(preview.points);
  const horizontal = points.map(point => point[plane.across]);
  const vertical = points.map(point => point[plane.down]);
  const left = Math.min(...horizontal), bottom = Math.min(...vertical);
  const width = Math.max(...horizontal) - left, height = Math.max(...vertical) - bottom;
  const scale = 138 / Math.max(width, height, 0.01);
  const caption = plane.name + ' view · sampled extent ' + width.toFixed(2) + ' × ' + height.toFixed(2) + ' m';

  return <>
    <Text style={styles.highlight}>Review draft · world {preview.base} → {preview.base + 1}</Text>
    <Text style={styles.label}>
      {preview.frames} of {captured} {captured === 1 ? 'frame' : 'frames'} qualified · {preview.voxels} candidate voxels
    </Text>
    <Text style={styles.note}>
      {preview.errorM === null ? 'Initial property origin' :
        'Survey check missed by ' + (preview.errorM * 100).toFixed(1) + ' cm'}
    </Text>
    <View style={styles.row}>
      {planes.map(option => <Button key={option.name} title={option.name}
        accessibilityLabel={option.name + ' view'} selected={plane === option}
        tone={plane === option ? 'primary' : 'quiet'} onPress={() => select(option)}/>)}
    </View>
    <View style={styles.plot} accessible accessibilityRole="image"
      accessibilityLabel={plane.name + ' view of candidate samples'}>
      {points.map((point,index) => (
        <View key={index} style={[styles.plotDot, {
          left: 74 + (point[plane.across] - left - width / 2) * scale,
          top: 74 + (point[plane.down] - bottom - height / 2) * scale * (plane.down === 1 ? -1 : 1),
        }]}/>
      ))}
    </View>
    <Text style={styles.note} accessibilityLiveRegion="polite">{caption}</Text>
    <Text style={styles.note}>
      {plane.axes}{points.length < preview.points.length && ' · Showing ' + points.length + ' of ' + preview.points.length + ' samples'}
    </Text>
  </>;
});
