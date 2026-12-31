import React, {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  AppState,
  KeyboardAvoidingView,
  Platform as OS,
  Pressable,
  ScrollView,
  StatusBar,
  Switch,
  Text,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { initialWindowMetrics, SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { correctionDescription, occupancyCorrectionProblem, parseOccupancyCount } from "../../shared/occupancy";
import type { OccupancyCorrection } from "../../shared/contracts";
import { returnDescription } from "../../shared/light-overrides";
import { LightControls, ResumeOverrides, RetireSelection } from "./LightControls";
import { canConfigure, Controller, pinnedLight, propertyNeedsRefresh, samePropertyReview, type LightPin, type State } from "./controller";
import { platform } from "./platform";
import { API_ENDPOINT } from "./config";

import { Button, confirm, Field, observation, styles } from "./ui";
import { AccountPanel } from "./AccountPanel";
import { SavedPasses } from "./SavedPasses";
import { PhoneNotice, SettingsPanel } from "./SettingsPanel";
import { PhoneSettings } from "./preferences";
import { MappingScreen } from "./MappingScreen";
import { ActivationCheck, cameraFlag, CameraHint, DeviceList, DeviceTitle, HomeOverview, isOverride,
  lightFlag, PinButton, PropertyList, sectionFlag, type Pins, type PropertyTab } from "./PropertyViews";
import { useZoneGroups, ZoneActivity, zoneLabel, type HomeView } from "./ZoneActivity";
import type { Runtime } from "./models";

function CoordinatorSettings({controller, disabled, reset, draft, setAddress}: {
  controller: Controller;
  disabled: boolean;
  reset: () => void;
  draft: string | null;
  setAddress: (value: string | null) => void;
}) {
  const origin = controller.api.origin;
  const required = new URL(origin).hostname.endsWith(".invalid");
  const open = required || draft !== null;
  const address = draft ?? "";
  return (
    <View style={styles.card}>
      <Text style={styles.kicker}>COORDINATOR</Text>
      {open ? (
        <>
          {!required && <Text style={styles.label} selectable>Current address · {origin}</Text>}
          <Text style={styles.note}>
            Use the HTTPS address supplied by your property owner. Confirm the address before entering your password.
            Each coordinator keeps its own local pairings and saved passes.
          </Text>
          <Field label="HTTPS address" inputMode="url" placeholder="https://…" value={address}
            editable={!disabled} onChange={setAddress} />
          <Button
            title="Use this coordinator"
            disabled={disabled || !address.trim() || address === origin}
            onPress={() => {
              reset();
              void controller.changeCoordinator(address).then(confirmed => {
                if (confirmed) setAddress(null);
              });
            }}
          />
          {!required && <Button title="Keep current address" tone="quiet" disabled={disabled}
            onPress={() => { reset(); setAddress(null); }} />}
        </>
      ) : (
        <>
          <Text style={styles.label}>{origin}</Text>
          <Button title="Change coordinator" tone="quiet" disabled={disabled}
            onPress={() => { reset(); setAddress(origin); }} />
        </>
      )}
    </View>
  );
}

function edgeLabel(edge: Runtime["edge"]): string {
  if (edge.state === "expired") return "Controller contact expired";
  if (edge.state === "unpaired") return "No controller paired";
  if (edge.state === "pairing" && edge.pairingExpiresAt)
    return "Pairing open until " + new Date(edge.pairingExpiresAt).toLocaleTimeString();
  if (!edge.online && edge.state !== "degraded")
    return edge.state === "offline" ? "Edge offline" : "Controller unconfirmed";
  if (edge.expiresAt == null) return "Lease unconfirmed";
  return edge.state === "degraded" ? "Edge degraded" : "Edge online";
}

type Selection = {
  tab: PropertyTab;
  home?: string;
  focus?: string;
  lightPin?: LightPin;
  overview?: HomeView;
  overrides?: boolean;
  editsOnly?: boolean;
  zone?: string;
};

export function Application({ controller }: { controller: Controller }) {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
  );
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [code, setCode] = useState("");
  const [selection, choose] = useState<Selection>({tab: "home"});
  const tab = selection.tab;
  const home = state.home?.id;
  const {focus, lightPin, overview, zone, overrides, editsOnly} = selection.home === home ? selection : {};
  const setTab = (next: PropertyTab, id?: string) => choose({tab: next, home, overview, focus: id});
  const showHome = (view: HomeView) => choose({tab: "home", home, overview: view});
  const openZone = (id: string) => choose({tab: "lights", home, overview, zone: id});
  const subtitle = state.home ? state.home.name + " · " + state.home.role : "Secure property control";
  const dark = useColorScheme() === "dark";
  const {width, height, fontScale} = useWindowDimensions();
  const compact = height < 680 || width < 355 || fontScale > 1.15;
  const rail = width >= 760 && height >= 540 && fontScale < 1.5;
  const [panel, setPanel] = useState<"settings" | "update" | "passes" | null>(null);
  const pins: Pins = {
    items: state.pins,
    set: home && state.home?.role !== "unverified" ? (target, selected) => controller.setPin(home, target, selected) : undefined,
    open: target => {
      // A live frame may arrive while the previous Home button is still on screen.
      const current = controller.getSnapshot();
      if (!current.runtime || !current.pins.includes(target)) return;
      if (target.tab === "lights") {
        if (pinnedLight(current.runtime, target)) choose({tab: "lights", home, overview, lightPin: target});
      } else if (target.tab === "zone") openZone(target.id);
      else setTab(target.tab, target.id);
    },
  };
  const exploringZones = tab === "home" && (overview?.zones || overview?.term.trim() || pins.items.some(pin => pin.tab === "zone"));
  const groups = useZoneGroups(!panel && (exploringZones || zone) ? state.runtime : null);
  const group = zone ? groups.get(zone) : undefined;
  const [preferences] = useState(() => new PhoneSettings(controller.api.credentials));
  const [join, setJoin] = useState(false);
  function openPanel(next: typeof panel, startWithJoin = false) {
    setJoin(startWithJoin);
    setPassword("");
    setCode("");
    if (next === "update") preferences.dismiss();
    setPanel(next);
  }
  const [showControls, setShowControls] = useState(false);
  useEffect(() => {
    preferences.foreground(AppState.currentState == null || AppState.currentState === "active");
    void preferences.initialize();
    void controller.initialize();
    const sub = AppState.addEventListener("change", (value) => {
      preferences.foreground(value === "active");
      void controller.setForeground(value === "active").catch(() => undefined);
    });
    return () => {
      sub.remove();
      preferences.dispose();
      void controller.dispose().catch(() => undefined);
    };
  }, [controller, preferences]);
  const configure = canConfigure(state.home);
  const needsRefresh = propertyNeedsRefresh(state);
  const stale = state.live !== "Live" || needsRefresh || !state.runtime?.edge.online || state.runtime.edge.expiresAt == null;
  const disabled = state.busy || !configure || needsRefresh;
  const needsAddress = new URL(controller.api.origin).hostname.endsWith(".invalid");
  const [coordinatorDraft, editCoordinator] = useState<string | null>(null);
  const signInLocked = state.busy || state.signOutPending || needsAddress || coordinatorDraft !== null;
  function signOut() {
    void controller.confirm(
      () => confirm("Sign out on this phone?",
        "This ends your account session and stops any active capture. Saved passes and local controller pairings stay on this phone."),
      () => controller.logout(),
    );
  }
  useEffect(() => { editCoordinator(null); }, [controller.api.origin, state.session]);
  useEffect(() => {
    if (!home) {
      choose({tab: "home"});
      setShowControls(false);
    } else choose(last => last.home === home ? last : {tab: last.tab, home});
  }, [home]);
  if (state.session === "loading") {
    return (
      <SafeAreaView style={[styles.root, styles.dark, styles.startup]}>
        <StatusBar barStyle="light-content" />
        <Text style={styles.brand}>LumenSight</Text>
        <ActivityIndicator color="#9cedcf" accessibilityLabel="Restoring session" />
        <Text style={styles.subtitle} accessible={false}>Restoring session…</Text>
      </SafeAreaView>
    );
  }
  const coordinator = state.session === "signedOut" && (
    <CoordinatorSettings controller={controller} draft={coordinatorDraft} setAddress={editCoordinator}
      disabled={state.busy || state.signOutPending} reset={() => { setPassword(""); setCode(""); }}/>
  );
  return (
    <SafeAreaView style={[styles.root, dark && styles.dark]}>
      <StatusBar barStyle={dark ? "light-content" : "dark-content"} />
      <KeyboardAvoidingView
        style={styles.canvas}
        behavior={OS.OS === "ios" ? "padding" : undefined}
      >
        <View style={styles.header}>
          <View style={styles.emblem} accessible={false}>
            <View style={styles.slash} />
            <View style={styles.slash} />
            <View style={[styles.slash, styles.slashGold]} />
          </View>
          <View style={styles.fill}>
            <Text accessibilityRole="header" style={styles.brand}>LumenSight</Text>
            <Text style={styles.subtitle} numberOfLines={2} accessibilityLabel={subtitle}>{subtitle}</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={panel ? "Done · Close " + panel : "Settings"}
            style={styles.settingsButton} disabled={state.busy || !!controller.mapping.active}
            accessibilityState={{disabled: state.busy || !!controller.mapping.active}}
            onPress={() => openPanel(panel ? null : "settings")}>
            <Text style={styles.selectedText}>{panel ? "Done" : "Settings"}</Text>
          </Pressable>
        </View>
        {!panel && !controller.mapping.active &&
          <PhoneNotice state={state} settings={preferences} viewUpdate={() => openPanel("update")}/>}
        {(controller.mapping.shutdownError || state.error) && (
          <ScrollView style={[styles.errorBox, {maxHeight: Math.min(132, height * 0.2)}]}>
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>
              {[controller.mapping.shutdownError, state.error].filter(Boolean).join(" ")}
            </Text>
          </ScrollView>
        )}
        {controller.mapping.stoppingCamera &&
          <Text style={styles.status} accessibilityLiveRegion="polite">Stopping camera…</Text>}
        {!!controller.mapping.shutdownError && !state.signOutPending &&
          <Button title="Retry camera stop" onPress={() => void controller.retryCameraStop()} />}
        {state.busy && <ActivityIndicator accessibilityLabel="Working" />}
        {panel === "passes" ? (
          <SavedPasses controller={controller} busy={state.busy || state.signOutPending} close={() => openPanel("settings")}/>
        ) : panel ? (
          <ScrollView key={panel} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <Text style={styles.title} accessibilityRole="header">{panel === "update" ? "Software update" : "Settings"}</Text>
            {panel === "settings" && state.session === "ready" &&
              <AccountPanel controller={controller} busy={state.busy} propertyAccess={state.home && state.home.id + "/" + state.home.role}
                startWithJoin={join}
                reviewSaved={() => openPanel("passes")}/>}
            {panel === "settings" && coordinator}
            {panel === "settings" && <Button title="Saved mapping passes" tone="quiet" disabled={state.busy}
              onPress={() => openPanel("passes")}/>}
            <SettingsPanel settings={preferences} updateOnly={panel === "update"}
              mappingBusy={!!controller.mapping.active || controller.mapping.uploadInProgress}/>
          </ScrollView>
        ) : state.session === "signedOut" ? (
          <ScrollView
            key={state.session}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.content}
          >
            {coordinator}
            <Text style={styles.title}>Sign in</Text>
            <Field label="Email" inputMode="email" value={email} onChange={setEmail} />
            <Field
              label="Password"
              editable={!signInLocked}
              value={password}
              onChange={setPassword}
              secret
            />
            <Button
              title="Sign in"
              disabled={signInLocked || !email || !password}
              onPress={() => {
                const submitted = password;
                setPassword("");
                void controller.login(email, submitted);
              }}
            />
            <Text style={styles.label} accessibilityRole="header">Invited to a household?</Text>
            <Text style={styles.note}>
              Verify the HTTPS address with the Owner and sign in with the invited email.
              For a new account, open Studio on the same server, choose Account → Create owner account and verify your authenticator.
              This creates a separate household.
            </Text>
            <Text style={styles.note}>
              After sign-in, choose Accept invitation in Properties or Settings → Load account details.
              A phone pairing code is only for local mapping.
            </Text>
            {state.signOutPending && (
              <Button
                title="Retry sign out"
                disabled={state.busy}
                onPress={() => {
                  void controller.logout();
                }}
              />
            )}
          </ScrollView>
        ) : state.session === "totp" ? (
          <ScrollView key={state.session} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <Text style={styles.title}>Two-factor verification</Text>
            <Text style={styles.note}>Use your authenticator or enter a one-time recovery code with its hyphens.</Text>
            <Field
              label="Authenticator or recovery code"
              value={code}
              onChange={setCode}
              secret
            />
            <Button
              title="Verify"
              disabled={state.busy || !code.trim()}
              onPress={() => {
                void controller.totp(code);
                setCode("");
              }}
            />
            <Button
              title="Cancel sign in"
              onPress={() => {
                setCode("");
                void controller.logout();
              }}
            />
          </ScrollView>
        ) : !state.home ? (
          <View style={styles.fill}>
            <PropertyList homes={state.homes} busy={state.busy} loaded={state.homesLoaded}
              join={() => openPanel("settings", true)}
              select={home => void controller.select(home)}/>
            <Button
              title="Refresh properties"
              tone="quiet"
              disabled={state.busy}
              onPress={() => {
                void controller.refresh();
              }}
            />
            <Button title="Sign out" tone="quiet" onPress={signOut} />
          </View>
        ) : (
          <View style={styles.fill}>
            {compact && (
              <View style={styles.actions}>
                <Text style={[styles.note, styles.fill]}>
                  Last applied {state.runtime?.applied ?? "unknown"}
                  {state.runtime && " · " + edgeLabel(state.runtime.edge)}
                  {" · "}{state.live}
                </Text>
                <Button title={showControls ? "Close controls" : "Property controls"} tone="quiet"
                  onPress={() => setShowControls(open => !open)} />
              </View>
            )}
            {(!compact || showControls) && (
              <ScrollView style={[styles.controls, {maxHeight: height * 0.39}]}>
                <View style={styles.actions}>
                  <Button
                    title="Properties"
                    tone="quiet"
                    onPress={() => {
                      if (controller.mapping.active) setTab("mapping");
                      else {
                        setTab("home");
                        void controller.select(null);
                      }
                    }}
                  />
                  <Button
                    title="Refresh"
                    tone="quiet"
                    disabled={state.busy}
                    onPress={() => {
                      void controller.refresh();
                    }}
                  />
                  <Button title="Sign out" tone="quiet" onPress={signOut} />
                </View>
                <Text style={styles.status}>
                  {state.runtime ? edgeLabel(state.runtime.edge) : "No runtime snapshot"} · {state.live}
                </Text>
                {state.runtime && (
                  <>
                    <Text style={styles.status}>
                      Requested {state.runtime.lifecycle} · {state.runtime.lifecycleStatus ?? "unconfirmed"}
                      {state.runtime.lifecycleError ? ` · ${state.runtime.lifecycleError.replace(/_/g, " ")}` : ""}
                    </Text>
                    <Text style={styles.status}>
                      Last applied {state.runtime.applied ?? "unknown"}
                      {state.runtime.appliedRevision == null ? "" : ` · config ${state.runtime.appliedRevision}`}
                      {" · "}World {state.runtime.worldRevision}
                    </Text>
                    <Text style={styles.status}>
                      Edge last observed {observation(state.runtime.edge.observedAt)}
                    </Text>
                  </>
                )}
                {state.home.role === "owner" && (
                  <View style={styles.actions}>
                    <Button
                      title="Shadow"
                      tone="quiet"
                      disabled={disabled || !state.runtime}
                      onPress={() => {
                        void controller.command("lifecycle", "", {
                          lifecycle: "shadow",
                        });
                      }}
                    />
                    <Button
                      title="Enable automation"
                      disabled={disabled || !state.runtime}
                      onPress={() => {
                        void controller.confirm(
                          () =>
                            confirm(
                              "Enable physical automation?",
                              `${state.home?.name} · world ${state.runtime?.worldRevision} · config ${state.runtime?.configRevision}\nThe edge will control confirmed fixtures when activation checks pass. Manual overrides remain in force.`,
                            ),
                          () =>
                            controller.command("lifecycle", "", {
                              lifecycle: "active",
                            }),
                          false,
                          current => samePropertyReview(state.runtime, current),
                        );
                      }}
                    />
                  </View>
                )}
              </ScrollView>
            )}
            <View style={[styles.fill, rail && styles.split]}>
              <View style={rail ? styles.rail : styles.row}>
                {([["home", "Home"], ["lights", "Lights"], ["cameras", "Cameras"], ["occupancy", "People"], ["mapping", "Map"]] as const).map(
                  ([name, label]) => (
                    <Pressable
                      key={name}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: name === tab }}
                      accessibilityLabel={label}
                      onPress={() => setTab(name)}
                      style={[styles.tab, rail && styles.railTab, tab === name && styles.selected]}
                    >
                      <Text style={[styles.tabText, tab === name && styles.selectedText]}>{label}</Text>
                    </Pressable>
                  ),
                )}
              </View>
              <View style={styles.fill}>
                {controller.mapping.capturing(state.home.id) && tab !== "mapping" && (
                  <Button title="Mapping pass active · Return to Map" onPress={() => setTab("mapping")} />
                )}
                {state.commandStatus && tab !== "mapping" &&
                  <Text style={styles.status} accessibilityLiveRegion="polite">{state.commandStatus}</Text>}
                {needsRefresh && (tab !== "mapping" || state.home.role === "unverified") &&
                  <Button title="Refresh property state" disabled={state.busy} onPress={() => void controller.refresh()}/>}
                {tab !== "mapping" && !state.runtime ? (
                  <View style={styles.content}>
                    <Text style={styles.label}>Waiting for the latest property readings.</Text>
                    <Button title="Retry connection" disabled={state.busy} onPress={() => void controller.refresh()}/>
                  </View>
                ) : tab === "home" && overview?.zones ? (
                  <ZoneActivity groups={groups} view={overview} change={showHome} open={openZone} stale={stale}
                    renderPin={(id, name) => <PinButton pins={pins} target={{tab: "zone", id}} label={"Zone · " + name}/>}/>
                ) : tab === "home" && state.runtime ? (
                  <HomeOverview key={state.home.id} runtime={state.runtime} stale={stale}
                    term={overview?.term ?? ""} change={showHome} groups={groups} openZone={openZone}
                    settings={preferences} open={setTab}
                    pins={pins} edits={state.countEdits.size}
                    showEdits={() => choose({tab: "occupancy", home, editsOnly: true})}
                    readiness={configure && !needsRefresh && state.runtime.applied !== "active" &&
                      <ActivationCheck key={`${state.home.role}/${state.runtime.worldRevision}/${state.runtime.configRevision}`}
                        controller={controller} runtime={state.runtime} busy={state.busy} open={setTab}/>}
                    showOverrides={() => choose({tab: "lights", home, overrides: true})}/>
                ) : tab === "lights" ? (
                  <DeviceList
                    key={state.home.id + "/lights/" + (zone ?? "")}
                    entries={zone ? group?.lights ?? [] : state.runtime?.lights ?? []}
                    focus={lightPin && state.runtime && state.pins.includes(lightPin) ? pinnedLight(state.runtime, lightPin)?.id : focus}
                    flag={lightFlag} search="Search lights"
                    override={isOverride} overridesOnly={overrides}
                    header={zone ? <View style={styles.card}>
                      <Text style={styles.kicker}>LINKED LIGHTS</Text>
                      <Text style={styles.label} accessibilityRole="header">{group ? zoneLabel(group.zone) : zone}</Text>
                      {stale && <Text style={styles.highlight}>Last known readings. Live controller status is unconfirmed.</Text>}
                      <View style={styles.row}>
                        <Button title={overview?.zones ? "Back to zones" : overview?.term.trim() ? "Back to search" : "Back to overview"}
                          tone="quiet" onPress={() => setTab("home")}/>
                        <Button title="Show all lights" tone="quiet" onPress={() => setTab("lights")}/>
                      </View>
                    </View> : configure && state.runtime && <ResumeOverrides controller={controller} name={state.home.name}
                      runtime={state.runtime} disabled={disabled || stale}/>}
                    empty={!zone ? "No lights selected. Choose Home Assistant lights in Studio." : group ? "No lights linked by ID in this snapshot." :
                      "This zone is no longer in the snapshot."}
                    renderItem={({ item }) => (
                      <View style={styles.card}>
                        <Text style={styles.kicker}>{item.managed === false ? "UNMANAGED" : "LIGHT"} · {item.entity ?? item.id}</Text>
                        <DeviceTitle pins={pins} tab="lights" item={item}/>
                        <Text style={styles.highlight}>
                          Reported: {item.reported} · Desired:{" "}
                          {item.desiredOn ? "on" : "off"}
                        </Text>
                        <Text style={styles.label}>
                          {item.connected ? "Connected" : "Disconnected"} ·{" "}
                          {item.mode.replace(/_/g, " ")} · {item.reason.replace(/_/g, " ")}
                        </Text>
                        {isOverride(item) && <Text style={styles.highlight}>{returnDescription(item.overrideUntil)}</Text>}
                        {item.zones.length ? <>
                          <Text style={styles.kicker}>ASSIGNED ZONES</Text>
                          <Text style={styles.label}>{item.zones.map(zoneLabel).join("\n")}</Text>
                          <Text style={styles.note}>In Auto, any zone marked On or Pending off can request light.</Text>
                        </> : <Text style={styles.label}>Zones: Unassigned</Text>}
                        <Text style={styles.label}>
                          Last observed: {observation(item.observedAt)}
                        </Text>
                        <Text style={styles.note}>
                          {item.classification === "indoor" ? "Indoor" : "Outside"}
                          {item.classification === "outdoor_property" && (item.inferred ? " · Inferred occupancy enabled" : " · Inferred occupancy disabled")}
                        </Text>
                        {configure && <>
                          <LightControls controller={controller} item={item} disabled={disabled}
                            key={JSON.stringify([item.id, item.entity, item.overrideId, state.runtime?.configRevision])}/>
                          {item.managed === false && state.runtime && state.home?.role === "owner" &&
                            <RetireSelection controller={controller} item={item} runtime={state.runtime}
                              home={state.home.name} disabled={disabled || stale}/>}
                          <Button
                            title={item.classification === "indoor" ? "Classify as outside" : "Classify as indoor"}
                            accessibilityLabel={`Classify as ${item.classification === "indoor" ? "outside" : "indoor"} for ${item.name} · ${item.entity ?? item.id}`}
                            disabled={disabled || item.managed === false}
                            tone="quiet"
                            onPress={() => {
                              void controller.command("classification", item.id, {
                                classification:
                                  item.classification === "indoor"
                                    ? "outdoor_property"
                                    : "indoor",
                                inferred_occupancy_eligible: false,
                              });
                            }}
                          />
                          {item.classification === "outdoor_property" && (
                            <View style={styles.row}>
                              <Text style={styles.label}>
                                Allow inferred outdoor occupancy
                              </Text>
                              <Switch
                                accessibilityLabel={`Allow inferred outdoor occupancy for ${item.name} · ${item.entity ?? item.id}`}
                                disabled={
                                  disabled || item.managed === false ||
                                  (!item.inferred && state.home?.role !== "owner")
                                }
                                value={item.inferred}
                                onValueChange={(value) => {
                                  void controller.command("classification", item.id, {
                                    classification: "outdoor_property",
                                    inferred_occupancy_eligible: value,
                                  });
                                }}
                              />
                            </View>
                          )}
                        </>}
                      </View>
                    )}
                  />
                ) : tab === "cameras" ? (
                  <DeviceList
                    key={state.home.id + "/cameras"}
                    entries={state.runtime?.cameras ?? []}
                    focus={focus} flag={cameraFlag} search="Search cameras"
                    empty="No fixed cameras in this snapshot."
                    renderItem={({ item }) => (
                      <View style={styles.card}>
                        <Text style={styles.kicker}>CAMERA · {item.id}</Text>
                        <DeviceTitle pins={pins} tab="cameras" item={item}/>
                        <Text style={styles.label}>
                          Last report {item.state.replace(/_/g, " ")} ·{" "}
                          {item.calibrated ? "Calibrated" : "Uncalibrated"}
                        </Text>
                        <CameraHint camera={item}/>
                        <Text style={styles.label}>
                          Eye calibration {item.eyeCalibrated == null ? "unknown" : item.eyeCalibrated ? "ready" : "missing"}
                          {item.calibration ? ` · ${item.calibration}` : ""}
                          {item.calibrationError ? ` · ${item.calibrationError.replace(/_/g, " ")}` : ""}
                        </Text>
                        <Text style={styles.highlight}>
                          Cloud permission {item.cloudEnabled ? "enabled" : "disabled"}
                          {" · "}Processing {item.cloudActive == null ? "unconfirmed" : item.cloudActive ? "active" : "inactive"}
                        </Text>
                        <Text style={styles.note}>
                          Last frame {observation(item.observedAt)}{item.frameStale ? " · stale" : ""}
                        </Text>
                        <Text style={styles.note}>
                          Last health report {observation(item.healthAt ?? null)}
                        </Text>
                        {state.home?.role === "owner" && <Button
                          title={item.cloudEnabled ? "Disable cloud inference" : "Enable cloud inference"}
                          accessibilityLabel={`${item.cloudEnabled ? "Disable" : "Enable"} cloud inference for ${item.name} · ${item.id}`}
                          disabled={disabled}
                          onPress={() => {
                            void controller.confirm(
                              () =>
                                item.cloudEnabled
                                  ? Promise.resolve(true)
                                  : confirm(
                                      "Enable encrypted cloud inference?",
                                      `${item.name} · ${item.id}\nThis allows this camera to send frames off the property for encrypted, memory-only cloud processing.`,
                                    ),
                              () =>
                                controller.command("cloud", item.id, {
                                  enabled: !item.cloudEnabled,
                                }),
                              false,
                              current => current?.cameras.some(camera =>
                                camera.id === item.id && camera.cloudEnabled === item.cloudEnabled &&
                                camera.name === item.name) === true,
                            );
                          }}
                        />}
                      </View>
                    )}
                  />
                ) : tab === "occupancy" && state.runtime ? (
                  <PeopleList key={state.home.id + "/" + state.home.role}
                    runtime={state.runtime} focus={focus}
                    pins={pins} edits={state.countEdits} editsOnly={editsOnly}
                    controller={controller} readOnly={!configure} disabled={disabled}/>
                ) : (
                  <MappingScreen
                    key={state.home.id}
                    controller={controller}
                    home={state.home}
                    runtime={state.runtime}
                    disabled={state.busy || !configure}
                  />
                )}
              </View>
            </View>
          </View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
function PeopleList({runtime, focus, controller, readOnly, disabled, pins, edits, editsOnly}: {
  runtime: Runtime; focus?: string; controller: Controller; readOnly: boolean; disabled: boolean;
  pins: Pins; edits: State["countEdits"]; editsOnly?: boolean;
}) {
  const [editing, setEditing] = useState<string>();
  useEffect(() => {
    // Removing a focused native input during a live update can skip its blur event.
    if (!editing) return;
    const section = runtime.sections.find(item => item.id === editing);
    if (!section || occupancyCorrectionProblem(section.coverage, section.inferred)) setEditing(undefined);
  }, [editing, runtime.sections]);
  const latest = new Map<string, OccupancyCorrection>();
  for (const result of runtime.corrections ?? []) {
    if (result.worldRevision === runtime.worldRevision) latest.set(result.sectionId, result);
  }
  return <DeviceList entries={runtime.sections} focus={focus} flag={sectionFlag} search="Search sections"
    edits={edits} editsOnly={editsOnly} editing={editing}
    empty="No occupancy sections in this snapshot."
    renderItem={({item}) => <Occupancy
      section={item} readOnly={readOnly} disabled={disabled}
      correction={latest.get(item.id)}
      pins={pins} queued={edits.get(item.id)?.queuedFrom !== undefined}
      value={edits.get(item.id)?.text ?? String(item.count)}
      onEditing={active => setEditing(current => active ? item.id : current === item.id ? undefined : current)}
      setValue={text => controller.editCount(runtime.homeId, item.id, text)}
      save={(count, unchanged) => {
        const reviewed = edits.get(item.id);
        void controller.confirm(
          () => confirm(
            "Correct " + item.name + " to " + count + "?",
            item.id + " · World " + runtime.worldRevision + " · The last reported count is " + item.count + ". This queues a correction and can affect automatic lighting.",
          ),
          () => controller.command("occupancy", item.id, {count}),
          false,
          current => unchanged() && controller.getSnapshot().countEdits.get(item.id) === reviewed &&
            samePropertyReview(runtime, current) && current?.sections.some(section =>
            section.id === item.id && section.name === item.name && section.count === item.count &&
            section.coverage === item.coverage && section.inferred === item.inferred) === true,
        );
      }}
    />}/>;
}

function Occupancy({
  section,
  correction,
  pins,
  queued,
  value,
  setValue,
  onEditing,
  readOnly,
  disabled,
  save,
}: {
  section: Runtime["sections"][number];
  correction?: OccupancyCorrection;
  pins: Pins;
  queued: boolean;
  value: string;
  setValue: (value: string) => void;
  onEditing: (active: boolean) => void;
  readOnly: boolean;
  disabled: boolean;
  save: (count: number, unchanged: () => boolean) => void;
}) {
  const {name, count, uncertainCount, outdoor, inferred} = section;
  const edit = useRef(0);
  const problem = occupancyCorrectionProblem(section.coverage, inferred);
  const parsed = parseOccupancyCount(value);
  const change = (text: string) => { ++edit.current; setValue(text); };
  const reset = () => { onEditing(false); change(String(count)); };
  const adjust = (step: number) => {
    if (parsed !== undefined) change(String(parsed + step));
  };
  return (
    <View style={styles.card}>
      <Text style={styles.kicker}>SECTION · {section.id}</Text>
      <DeviceTitle pins={pins} tab="occupancy" item={section}/>
      <Text style={styles.label}>
        {count} {count === 1 ? "person" : "people"} ·{" "}
        {uncertainCount == null
          ? section.uncertain ? "Uncertainty reported" : "Uncertain count unknown"
          : `${uncertainCount} uncertain`}
      </Text>
      <Text style={styles.note}>
        {outdoor ? "Outdoor property" : "Indoor"} · Coverage {section.coverage ?? "unknown"}
        {section.coverageUncertain ? " (uncertain)" : ""}
      </Text>
      <Text style={styles.note}>
        Inferred occupancy {inferred == null ? "unknown" : inferred ? "enabled" : "disabled"}
      </Text>
      {!readOnly && problem && <Text style={styles.note}>{problem}</Text>}
      {correction && <Text style={correction.status === "rejected" ? styles.highlight : styles.note}>
        Latest request · {correctionDescription(correction)}
      </Text>}
      {value !== String(count) && (!correction || !queued) && <Text style={styles.note}>{queued
        ? "Correction queued. Check the next reported count before trying again."
        : "This edit stays on this phone while the property is open."}</Text>}
      {!readOnly && problem && value !== String(count) &&
        <Button title={"Clear local edit for " + name} tone="quiet" onPress={reset}/>}
      {!readOnly && !problem && <>
        <Field
          label={`Correct count for ${name}`}
          value={value}
          onChange={change}
          onFocus={() => onEditing(true)}
          onBlur={() => onEditing(false)}
          numeric
        />
        {parsed === undefined && <Text style={styles.highlight}>Enter a whole number from 0 to 10,000.</Text>}
        <View style={styles.row}>
          <Button title="−1" accessibilityLabel={`Subtract one from ${name}`} tone="quiet"
            disabled={parsed === undefined || parsed <= 0} onPress={() => adjust(-1)}/>
          <Button title="+1" accessibilityLabel={`Add one to ${name}`} tone="quiet"
            disabled={parsed === undefined || parsed >= 10_000} onPress={() => adjust(1)}/>
          {value !== String(count) && <Button title={`Reset to ${count}`} accessibilityLabel={`Reset ${name} to reported count`}
            tone="quiet" onPress={reset}/>}
        </View>
        <Button
          title={`Reconcile ${name}`}
          disabled={disabled || parsed === undefined}
          onPress={() => {
            if (parsed === undefined) return;
            const reviewed = edit.current;
            save(parsed, () => reviewed === edit.current);
          }}
        />
      </>}
    </View>
  );
}
export default function App() {
  const [controller] = useState(() => new Controller(platform, API_ENDPOINT));
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <Application controller={controller} />
    </SafeAreaProvider>
  );
}
