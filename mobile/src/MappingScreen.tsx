import React, { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { canConfigure, type Controller, type Property } from "./controller";
import type { Runtime } from "./models";
import { captureMinimum, minimumFrames, minimumSpanSeconds } from "./mapping-contract";
import { MappingPreview } from "./MappingPreview";
import { MappingSurvey } from "./MappingSurvey";
import { SavedPassList } from "./SavedPassList";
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
        inputMode="url"
        editable={!disabled}
        onChange={setAddress}
      />
      <Field
        label="One-time pairing code"
        secret
        value={pairCode}
        editable={!disabled}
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

export function MappingScreen({controller, home, runtime, disabled}: {
  controller: Controller; home: Property; runtime: Runtime | null; disabled: boolean;
}) {
  const mapping = controller.mapping;
  const available = mapping.available;
  const allowed = canConfigure(home);
  const capturing = allowed && mapping.capturing(home.id);
  const passes = allowed ? mapping.passes(home.id) : [];
  const active = capturing ? passes.find(pass => pass.capture_id === mapping.active) : undefined;
  const status = mapping.statusDetail ? null : mapping.status;
  const revision = mapping.status?.worldRevision ?? runtime?.worldRevision;
  const required = (mapping.status?.registrationRequired ?? (revision !== undefined && revision > 0)) ||
    (capturing && mapping.surveyCount > 0);
  const surveyWarning = capturing && revision !== undefined ? mapping.surveyIssue(revision) : undefined;
  const locked = disabled || !available;
  const depth = mapping.capabilities?.depth_mode;
  const results = allowed && !capturing ? mapping.recentResults(home.id) : [];
  const poseAdvice = mapping.rgbOnly
    ? "RGB alone cannot build a map. Complete AR setup if offered, or use a phone with pose tracking."
    : depth === "pose_only" && status?.fallback === false
      ? "Use a phone with metric depth or configure the optional depth model on the controller."
      : "";
  const short = mapping.trackedFrames < minimumFrames || mapping.poseSeconds < minimumSpanSeconds;
  const missingSurvey = required && (mapping.surveyCount !== 3 || revision === undefined || !!surveyWarning);
  const finish = () => {
    const id = mapping.active;
    // A pending coordinator request must not leave deletion as the only way to stop.
    const stop = () => id && controller.getSnapshot().busy ? mapping.stopAndSave(id) : controller.capture("finish");
    if (!missingSurvey && !poseAdvice && !short) return void stop();
    const message = [
      poseAdvice,
      missingSurvey && (surveyWarning ?? "The controller needs all three surveyed positions to merge this pass."),
      short && captureMinimum,
      "Choose Cancel to keep recording or Confirm to stop now.",
    ].filter(Boolean).join("\n\n");
    void controller.confirm(
      () => confirm(missingSurvey ? "Finish without a usable survey?" : "Finish this pass early?", message),
      stop, true,
    );
  };
  useEffect(() => {
    if (allowed && available) void mapping.checkCapabilities(home.id);
  }, [allowed, available, home.id, mapping, runtime?.worldRevision, capturing, passes.length]);

  const device = (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.kicker}>DEVICE &amp; CONTROLLER</Text>
      <Text style={styles.label}>
        {capturing && mapping.rgbOnly ? "The active camera is recording RGB without pose tracking."
          : String(mapping.capabilities?.reason ?? "Camera capabilities have not been checked.")}
      </Text>
      <Text style={styles.label}>
        Device depth · {capturing && mapping.rgbOnly ? "Unavailable" : depth === "metric" ? "Metric" : depth === "pose_only"
          ? "Pose only" : depth === "unavailable" ? "Unavailable" : "Unchecked"}
      </Text>
      <Text style={styles.label}>
        Controller depth estimation · {!status ? "Unknown" : status.fallback ? "Configured" : "Unavailable"}
      </Text>
      {status && !status.activeLease && (
        <Text style={styles.highlight}>Controller lease inactive. Publication must wait.</Text>
      )}
      {!capturing && !!poseAdvice && <Text style={styles.highlight}>{poseAdvice}</Text>}
      {depth === "checking" && !mapping.rgbOnly &&
        <Text style={styles.note}>Complete AR setup if prompted. Tracking is checked when recording starts.</Text>}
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
  );
  const pairing = allowed ? (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.kicker}>LOCAL PAIRING</Text>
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
  ) : undefined;
  const header = (
    <>
      <Text style={styles.title} accessibilityRole="header">Guided property mapping</Text>
      {capturing ? (
        <View style={styles.card}>
          <Text style={styles.kicker}>CURRENT RECORDING</Text>
          <Text style={styles.label}>
            {active ? `This pass · ${active.next_sequence} captured · ${active.next_sequence - active.pending_frames} acknowledged · ${active.pending_frames} pending`
              : "Waiting for recording details"}
          </Text>
          <Text style={styles.highlight}>
            Pose {mapping.tracked === null ? "waiting" : mapping.tracked ? "tracked" : "unavailable"} ·{" "}
            {mapping.metric === null ? "Waiting for depth" : mapping.metric ? "Metric frame" : "No metric frame"}
          </Text>
          <Text style={styles.label}>
            {`${mapping.trackedFrames} tracked over ${Math.floor(mapping.poseSeconds * 10) / 10} s`}
          </Text>
          <Text style={styles.note}>{captureMinimum} It checks frame quality after upload.</Text>
          {!!poseAdvice && <Text style={styles.highlight} accessibilityLiveRegion="polite">{poseAdvice}</Text>}
          {mapping.tracked === false && !mapping.rgbOnly &&
            <Text style={styles.note}>Hold still with textured surfaces in view to recover tracking.</Text>}
        </View>
      ) : (
        <>
          <Text style={styles.note}>
            Phone capture runs only during a pass. It cannot create fixtures or light zones.
            {!allowed && " A Manager or Owner can map this property."}
          </Text>
          {device}
        </>
      )}
      {!capturing && allowed && (
        <Button title="Start mapping pass"
          disabled={locked || !!mapping.active || mapping.pairingRejected || mapping.capabilities?.camera_available === false}
          onPress={() => { void controller.capture("start"); }} />
      )}
      {allowed && <View style={styles.row}>
        <Button title="Finish this pass" tone={capturing ? "primary" : "quiet"} disabled={!available || !capturing}
          onPress={finish} />
        <Button title="Cancel and delete pass" tone="danger" disabled={!capturing}
          onPress={() => {
            void controller.confirm(
              () => confirm("Delete this mapping pass?", "This deletes local encrypted frames for this pass."),
              () => controller.capture("cancel"), true,
            );
          }} />
      </View>}
      {capturing && required && revision !== undefined && (
        <MappingSurvey key={mapping.active + "/" + revision}
          controller={controller} revision={revision} disabled={locked} />
      )}
      {!!mapping.detail && !results.some(([,result]) => result.detail === mapping.detail) &&
        <Text accessibilityLiveRegion="polite" style={styles.label}>{mapping.detail}</Text>}
      {results.length > 0 && <View style={styles.card}>
        <Text accessibilityRole="header" style={styles.kicker}>RECENT PASS RESULTS</Text>
        {results.map(([id,{detail,evidence}]) => <View key={id}>
          <Text style={styles.note} selectable>Pass {id}</Text>
          {!!evidence && <Text style={styles.note}>{evidence}</Text>}
          <Text style={styles.label} accessibilityLiveRegion="polite">{detail}</Text>
          <Button title="Dismiss result" tone="quiet" accessibilityLabel={"Dismiss result for pass " + id}
            onPress={() => mapping.dismissResult(home.id,id)} />
        </View>)}
      </View>}
      <Text style={styles.label}>
        Encrypted pending frames: {passes.reduce((total, pass) => total + pass.pending_frames, 0)}
      </Text>
      {mapping.uploadsPaused && allowed && (
        <Text accessibilityLiveRegion="polite" style={styles.highlight}>
          Uploads paused. A request already sent may finish. Recording can continue on this phone.
        </Text>
      )}
      {allowed && <View style={styles.row}>
        <Button title={mapping.uploadsPaused ? "Resume uploads" : "Pause uploads"} tone="quiet"
          disabled={!available || mapping.pairingRejected || (mapping.uploadsPaused && disabled)}
          onPress={() => { void mapping.setUploadsPaused(home.id, !mapping.uploadsPaused); }} />
        {!mapping.uploadsPaused && <Button title="Retry upload" disabled={locked || mapping.pairingRejected} tone="quiet"
          onPress={() => { void controller.capture("sync"); }} />}
      </View>}
      {capturing && device}
      {capturing && passes.length > 1 &&
        <Text style={styles.note}>Finish or cancel this pass to review other saved recordings.</Text>}
    </>
  );

  return (
    <SavedPassList
      key={home.id + "/" + (capturing ? "capture/" + mapping.active : "saved/" + home.role)}
      passes={capturing ? [] : passes.filter(pass => pass.state !== "active")}
      review={mapping}
      header={header}
      pairing={pairing}
      renderPass={pass => {
        const id = pass.capture_id;
        const preview = mapping.previews.get(id);
        const problem = mapping.uploadProblems.get(id);
        const waiting = pass.state === "finished" && pass.next_sequence > 0 && !pass.pending_frames && !preview;
        const uploadDisabled = locked || mapping.uploadInProgress || mapping.uploadsPaused || mapping.pairingRejected;
        const resolve = (action: "apply" | "discard") => {
          const unsent = pass.pending_frames + (pass.pending_frames === 1 ? " unsent frame" : " unsent frames");
          void controller.confirm(
            () => action === "apply"
              ? confirm("Apply this reconstruction?", `Pass ${id}\nMerge the surveyed candidate into ${home.name} at world ${preview?.base}? Review the displayed extent and world revision first.`)
              : confirm("Discard this pass?", `${home.name} · Pass ${id}\nPermanently delete this pass and its ${unsent} from the phone? The phone will also try to remove the pass from the controller.`),
            () => controller.resolvePass(id, action, preview?.digest),
            false,
            () => (action === "apply" || !mapping.uploadInProgress) &&
              mapping.passes(home.id).some(current => current.capture_id === id &&
              current.state === pass.state && current.pending_frames === pass.pending_frames &&
              current.next_sequence === pass.next_sequence && current.created_at === pass.created_at),
          );
        };
        return (
          <View style={styles.card}>
            <Text style={styles.kicker} accessibilityRole="header">PASS · {new Date(pass.created_at).toLocaleString()}</Text>
            <Text style={styles.note} selectable>Pass {id}</Text>
            {preview ? (
              <>
                <MappingPreview key={preview.digest} preview={preview} captured={pass.next_sequence} />
                <Button title="Apply reviewed map" disabled={locked || mapping.pairingRejected}
                  onPress={() => resolve("apply")} />
              </>
            ) : <Text style={styles.label}>
              {`Frames acknowledged · ${pass.next_sequence - pass.pending_frames} of ${pass.next_sequence} · ${pass.pending_frames} pending`}
            </Text>}
            {problem && <Text style={styles.highlight} accessibilityLiveRegion="polite">
              Last upload attempt · {problem}
            </Text>}
            {waiting && !problem &&
              <Text style={styles.note}>All frames acknowledged. Waiting for the final result from the controller.</Text>}
            {!preview && pass.state === "finished" && pass.next_sequence > 0 &&
              <Button title={waiting ? "Check final result" : "Retry this pass"} tone="quiet"
                accessibilityLabel={(waiting ? "Check final result for pass " : "Retry upload for pass ") + id}
                disabled={uploadDisabled}
                onPress={() => { void controller.resolvePass(id, "retry"); }} />}
            {!pass.next_sequence && <Text style={styles.note}>No recorded frames to upload.</Text>}
            {pass.state === "interrupted" && pass.next_sequence > 0 && (
              <>
                <Text style={styles.highlight}>Interrupted recording</Text>
                <Text style={styles.note}>
                  This pass stays on your phone until you choose. Upload the recorded frames for review or start a new pass.
                </Text>
                {pass.next_sequence < minimumFrames &&
                  <Text style={styles.highlight}>This pass is too short to build a map. {captureMinimum}</Text>}
                <Button title="Finish and upload" disabled={uploadDisabled}
                  onPress={() => { void controller.resolvePass(id, "finish"); }} />
              </>
            )}
            <Button title="Discard saved pass" tone="danger" disabled={locked || mapping.uploadInProgress}
              onPress={() => resolve("discard")} />
          </View>
        );
      }}
    />
  );
}
