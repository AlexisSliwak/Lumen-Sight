import React, { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { canConfigure, type Controller, type Property } from "./controller";
import type { Runtime } from "./models";
import type { CapturePreview } from "./mapping-contract";
import { Button, confirm, Field, styles } from "./ui";

function PairingForm({ controller, disabled }: { controller: Controller; disabled: boolean }) {
  const [address, setAddress] = useState(""),
    [pairCode, setPairCode] = useState("");
  const [device, setDevice] = useState<string | null>(null);
  const available = controller.mapping.canForgetPairing;
  useEffect(() => {
    let current = true;
    if (available) {
      void controller.phoneFingerprint().then(value => {
        if (current) setDevice(value);
      }).catch(() => {
        if (current) setDevice(null);
      });
    }
    return () => { current = false; };
  }, [controller, available]);
  return (
    <>
      <Field
        label="Local edge HTTPS address"
        value={address}
        onChange={setAddress}
      />
      <Field
        label="One-time pairing code"
        secret
        value={pairCode}
        onChange={setPairCode}
      />
      <Button
        title="Pair local edge"
        disabled={disabled || !address || !pairCode}
        onPress={() => {
          void controller.pair(address, pairCode, (fingerprint) =>
            confirm(
              "Confirm local edge identity",
              `Compare this fingerprint with Pair a phone in the desktop app before confirming:\n${fingerprint}`,
            ),
          ).then(() => {
            if (!controller.getSnapshot().error)
              setPairCode(current => current === pairCode ? "" : current);
          });
        }}
      />
      {device && (
        <>
          <Text style={styles.label}>This phone · {device.slice(0, 12)}</Text>
          <Text style={styles.note} selectable>Device fingerprint · {device}</Text>
          <Text style={styles.note}>
            To retire this phone, ask an Owner to open Paired phones in Studio for each property and revoke every active session with this fingerprint.
            End coordinator sign-ins separately in Active sessions.
          </Text>
        </>
      )}
    </>
  );
}

function Survey({controller, revision, disabled}: {
  controller: Controller; revision: number; disabled: boolean;
}) {
  const mapping = controller.mapping;
  const [text, setText] = useState("");
  const coordinates = text.trim().replace(/−/g, "-").split(/[\s,]+/);
  const [x, y, z] = coordinates.map(Number);
  const valid = coordinates.length === 3 && coordinates.every(s =>
    /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(s) && Math.abs(Number(s)) <= 100_000);
  const point: [number, number, number] | undefined =
    valid && x !== undefined && y !== undefined && z !== undefined ? [x, y, z] : undefined;
  const issue = mapping.surveyIssue(revision, point) ??
    (text.trim() && !point ? "Enter three numbers separated by spaces, each from −100000 to 100000." : "");
  return (
    <View style={styles.card}>
      <Text style={styles.kicker}>SURVEY · WORLD {revision}</Text>
      <Text style={styles.title}>{mapping.surveyCount} of 3 positions marked</Text>
      <Text style={styles.label}>
        Use three known camera positions in the desktop model. Hold the rear lens at each mark.
        Separate A and B by at least 1 m. Place C at least 0.5 m to the side of that line.
      </Text>
      <Text style={styles.note}>
        Enter X, height Y and Z in metres. Tap Mark and hold still until the count advances.
        The controller checks C independently within 10 cm.
      </Text>
      {!!issue && <Text style={styles.highlight} accessibilityLiveRegion="polite">{issue}</Text>}
      {mapping.surveyCount < 3 && (
        <>
          <Field label="Camera X Y Z in metres" value={text} onChange={setText}
            placeholder="0 1.4 −2.5" editable={!disabled && !mapping.surveyWaiting} />
          <Button
            title={mapping.surveyWaiting ? "Waiting for next pose" : `Mark position ${"ABC"[mapping.surveyCount]}`}
            disabled={disabled || mapping.tracked !== true || mapping.surveyWaiting || !point || !!issue}
            onPress={() => {
              if (point && !issue) void controller.mark(point, revision);
            }}
          />
        </>
      )}
    </View>
  );
}

function Preview({preview}: {preview: CapturePreview}) {
  const samples = preview.points.filter((_, index) => index % Math.max(1, Math.ceil(preview.points.length / 128)) === 0);
  const xs = preview.points.map(([x]) => x);
  const zs = preview.points.map(([, , z]) => z);
  const x0 = Math.min(...xs), z0 = Math.min(...zs);
  const spanX = Math.max(...xs) - x0, spanZ = Math.max(...zs) - z0;
  const scale = 138 / Math.max(spanX, spanZ, 0.01);
  return (
    <>
      <Text style={styles.highlight}>Review draft · world {preview.base} → {preview.base + 1}</Text>
      <Text style={styles.label}>{preview.frames} qualified frames · {preview.voxels} candidate voxels</Text>
      <Text style={styles.note}>
        {preview.errorM === null ? "Initial property origin" :
          `Survey check missed by ${(preview.errorM * 100).toFixed(1)} cm`}
      </Text>
      {samples.length > 0 && (
        <>
          <View style={styles.plot} accessible accessibilityLabel="Top view of candidate samples">
            {samples.map(([x, , z], index) => (
              <View key={index} style={[styles.plotDot, {
                left: 74 + (x - x0 - spanX / 2) * scale,
                top: 74 + (z - z0 - spanZ / 2) * scale,
              }]} />
            ))}
          </View>
          <Text style={styles.note}>
            Top view · sampled extent {spanX.toFixed(2)} × {spanZ.toFixed(2)} m
          </Text>
        </>
      )}
    </>
  );
}

export function MappingScreen({controller, home, runtime, disabled}: {
  controller: Controller; home: Property; runtime: Runtime | null; disabled: boolean;
}) {
  const mapping = controller.mapping;
  const available = mapping.available;
  const allowed = canConfigure(home);
  const capturing = mapping.capturing(home.id);
  const passes = allowed ? mapping.passes(home.id) : [];
  const status = mapping.statusDetail ? null : mapping.status;
  const revision = mapping.status?.worldRevision ?? runtime?.worldRevision;
  const required = (mapping.status?.registrationRequired ?? (revision !== undefined && revision > 0)) ||
    (capturing && mapping.surveyCount > 0);
  const surveyWarning = capturing && revision !== undefined ? mapping.surveyIssue(revision) : undefined;
  const locked = disabled || !available;
  const depth = mapping.capabilities?.depth_mode;
  useEffect(() => {
    if (allowed && available) void mapping.checkCapabilities(home.id);
  }, [allowed, available, home.id, mapping, runtime?.worldRevision, capturing, passes.length]);

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.title}>Guided property mapping</Text>
      <Text style={styles.note}>
        Phone capture runs only during a pass. It cannot create fixtures or light zones.
        {!allowed && " A Manager or Owner can map this property."}
      </Text>
      <View style={styles.card}>
        <Text style={styles.kicker}>DEVICE &amp; CONTROLLER</Text>
        <Text style={styles.label}>
          {String(mapping.capabilities?.reason ?? "Camera capabilities have not been checked.")}
        </Text>
        <Text style={styles.label}>
          Device depth · {depth === "metric" ? "Metric" : depth === "pose_only"
            ? "Pose only" : depth === "unavailable" ? "Unavailable" : "Unchecked"}
        </Text>
        <Text style={styles.label}>
          Controller depth estimation · {!status ? "Unknown" : status.fallback ? "Configured" : "Unavailable"}
        </Text>
        {status && !status.activeLease && (
          <Text style={styles.highlight}>Controller lease inactive. Publication must wait.</Text>
        )}
        {depth === "pose_only" && status?.fallback === false && (
          <Text style={styles.highlight}>
            Use a phone with metric depth or configure the optional depth model on the controller.
          </Text>
        )}
        {revision !== undefined && (
          <Text style={styles.label}>
            {mapping.status && !status ? "Last known world" : "World"} {revision} · {required ? "Three surveyed positions required" : "First pass establishes the origin"}
          </Text>
        )}
        {!!mapping.statusDetail && <Text style={styles.note}>{mapping.statusDetail}</Text>}
        {allowed && (
          <Button title="Check controller" tone="quiet" disabled={locked || mapping.pairingRejected}
            onPress={() => { void mapping.checkCapabilities(home.id); }} />
        )}
      </View>
      {!!mapping.detail && <Text accessibilityLiveRegion="polite" style={styles.label}>{mapping.detail}</Text>}
      <Text style={styles.label}>
        Encrypted pending frames: {passes.reduce((total, pass) => total + pass.pending_frames, 0)}
      </Text>
      {mapping.uploadsPaused && allowed && (
        <Text accessibilityLiveRegion="polite" style={styles.highlight}>
          Uploads paused. A request already sent may finish. Recording can continue on this phone.
        </Text>
      )}
      {capturing && (
        <Text style={styles.highlight}>
          {passes.find(pass => pass.capture_id === mapping.active)?.next_sequence ?? 0} captured · Pose {mapping.tracked === null ? "waiting" : mapping.tracked ? "tracked" : "unavailable"} ·{" "}
          {mapping.metric ? "Metric frame" : "No metric frame"}
        </Text>
      )}
      {capturing && required && revision !== undefined && (
        <Survey key={mapping.active + "/" + revision + "/" + mapping.surveyCount}
          controller={controller} revision={revision} disabled={locked} />
      )}
      {!capturing && allowed && (
        <Button title="Start mapping pass"
          disabled={locked || !!mapping.active || mapping.pairingRejected || mapping.capabilities?.camera_available === false}
          onPress={() => { void controller.capture("start"); }} />
      )}
      {allowed && <View style={styles.row}>
        <Button title="Finish this pass" disabled={locked || !capturing}
          onPress={() => {
            if (required && (mapping.surveyCount !== 3 || revision === undefined || surveyWarning)) {
              void controller.confirm(
                () => confirm("Finish without a usable survey?",
                  surveyWarning ??
                  "The controller cannot merge this pass. Continue capturing to mark all three positions."),
                () => controller.capture("finish"), true,
              );
            } else void controller.capture("finish");
          }} />
        <Button title="Cancel and delete pass" tone="danger" disabled={!allowed || !capturing}
          onPress={() => {
            void controller.confirm(
              () => confirm("Delete this mapping pass?", "This deletes local encrypted frames for this pass."),
              () => controller.capture("cancel"), true,
            );
          }} />
      </View>}
      {allowed && <View style={styles.row}>
        <Button title={mapping.uploadsPaused ? "Resume uploads" : "Pause uploads"} tone="quiet"
          disabled={!available || mapping.pairingRejected || (mapping.uploadsPaused && disabled)}
          onPress={() => { void mapping.setUploadsPaused(home.id, !mapping.uploadsPaused); }} />
        {!mapping.uploadsPaused && <Button title="Retry upload" disabled={locked || mapping.pairingRejected} tone="quiet"
          onPress={() => { void controller.capture("sync"); }} />}
      </View>}
      {allowed && passes.filter(pass => pass.state !== "active").map(pass => {
        const id = pass.capture_id;
        const preview = mapping.previews.get(id);
        const problem = mapping.uploadProblems.get(id);
        const resolve = (action: "apply" | "discard") => {
          void controller.confirm(
            () => action === "apply"
              ? confirm("Apply this reconstruction?", `Pass ${id}\nMerge the surveyed candidate into ${home.name} at world ${preview?.base}? Review the displayed extent and world revision first.`)
              : confirm("Discard this pass?", `${home.name} · Pass ${id}\nPermanently delete this pass and its ${pass.pending_frames} unsent frames from the phone?`),
            () => controller.resolvePass(id, action, preview?.digest),
          );
        };
        return (
          <View key={id} style={styles.card}>
            <Text style={styles.kicker}>PASS · {new Date(pass.created_at).toLocaleString()}</Text>
            <Text style={styles.note} selectable>Pass {id}</Text>
            {preview ? (
              <>
                <Preview preview={preview} />
                <Button title="Apply reviewed map" disabled={locked || capturing}
                  onPress={() => resolve("apply")} />
              </>
            ) : <Text style={styles.label}>
              {`Frames acknowledged · ${pass.next_sequence - pass.pending_frames} of ${pass.next_sequence} · ${pass.pending_frames} pending`}
            </Text>}
            {problem && <Text style={styles.highlight} accessibilityLiveRegion="polite">
              Last upload attempt · {problem}
            </Text>}
            {!preview && !problem && pass.state === "finished" && pass.next_sequence > 0 && pass.pending_frames === 0 &&
              <Text style={styles.note}>All frames acknowledged. Waiting for the final result from the controller.</Text>}
            {!preview && pass.state === "finished" && pass.next_sequence > 0 && passes.length > 1 &&
              <Button title="Retry this pass" tone="quiet" accessibilityLabel={"Retry upload for pass " + id}
                disabled={locked || capturing || mapping.uploadInProgress || mapping.uploadsPaused || mapping.pairingRejected}
                onPress={() => { void controller.resolvePass(id, "retry"); }} />}
            {pass.state === "interrupted" && (
              <>
                <Text style={styles.highlight}>Interrupted recording</Text>
                <Text style={styles.note}>
                  This pass stays on your phone until you choose. Upload the recorded frames for review or start a new pass.
                </Text>
                <Button title="Finish and upload" disabled={locked || capturing || mapping.pairingRejected || mapping.uploadsPaused}
                  onPress={() => { void controller.resolvePass(id, "finish"); }} />
              </>
            )}
            <Button title="Discard saved pass" tone="danger" disabled={locked || capturing}
              onPress={() => resolve("discard")} />
          </View>
        );
      })}
      {allowed && (
        <View style={styles.card}>
          <Text style={styles.kicker}>LOCAL PAIRING</Text>
          <Text style={styles.note}>
            {home.role === "owner" ? "Open Pair a phone in the desktop app." :
              "An Owner can generate a Pair a phone code in the desktop app."}
          </Text>
          <PairingForm controller={controller} disabled={locked || capturing} />
          <Button title="Forget local pairing" tone="danger" disabled={disabled || !mapping.canForgetPairing}
            onPress={() => {
              void controller.confirm(
                () => confirm("Forget the local pairing for " + home.name + "?",
                  "This phone will keep its saved passes. Pair again to upload them. To retire the phone, an Owner must also revoke every matching local session in Paired phones."),
                () => controller.forgetPairing(),
              );
            }} />
        </View>
      )}
    </ScrollView>
  );
}
