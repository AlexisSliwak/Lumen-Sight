import React, {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  AppState,
  FlatList,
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
import { Controller } from "./controller";
import { platform } from "./platform";
import { API_ENDPOINT } from "./config";

import { Button, confirm, Field, observation, styles } from "./ui";
import { AccountPanel } from "./AccountPanel";
import { PhoneNotice, SettingsPanel } from "./SettingsPanel";
import { PhoneSettings } from "./preferences";
import { MappingScreen } from "./MappingScreen";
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
  if (!edge.online && edge.state !== "degraded")
    return edge.state === "offline" ? "Edge offline" : "Controller unconfirmed";
  if (edge.expiresAt == null) return "Lease unconfirmed";
  return edge.state === "degraded" ? "Edge degraded" : "Edge online";
}

export function Application({ controller }: { controller: Controller }) {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
  );
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [code, setCode] = useState("");
  const [tab, setTab] = useState<
    "lights" | "cameras" | "occupancy" | "mapping"
  >("lights");
  const subtitle = state.home ? state.home.name + " · " + state.home.role : "Secure property control";
  const dark = useColorScheme() === "dark";
  const {width, height, fontScale} = useWindowDimensions();
  const compact = height < 680 || width < 355 || fontScale > 1.15;
  const [panel, setPanel] = useState<"settings" | "update" | null>(null);
  const [preferences] = useState(() => new PhoneSettings(controller.api.credentials));
  function openPanel(next: typeof panel) {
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
  const configure = state.home?.role !== "viewer" && !!state.home;
  const disabled = state.busy || !configure;
  const needsAddress = new URL(controller.api.origin).hostname.endsWith(".invalid");
  const [coordinatorDraft, editCoordinator] = useState<string | null>(null);
  const signInLocked = state.busy || state.signOutPending || needsAddress || coordinatorDraft !== null;
  useEffect(() => { editCoordinator(null); }, [controller.api.origin, state.session]);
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
        {panel ? (
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <Text style={styles.title} accessibilityRole="header">{panel === "update" ? "Software update" : "Settings"}</Text>
            {panel === "settings" && state.session === "ready" &&
              <AccountPanel key={state.home?.id + "/" + state.home?.role} controller={controller} busy={state.busy}/>}
            {panel === "settings" && coordinator}
            <SettingsPanel settings={preferences} updateOnly={panel === "update"}/>
          </ScrollView>
        ) : state.session === "signedOut" ? (
          <ScrollView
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
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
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
            <FlatList
              data={state.homes}
              keyExtractor={(home) => home.id}
              contentContainerStyle={styles.content}
              ListEmptyComponent={
                <Text style={styles.label}>No properties are available.</Text>
              }
              renderItem={({ item }) => (
                <Button
                  title={`${item.name} · ${item.role} · last check ${item.edgeOnline ? "online" : "offline"}`}
                  onPress={() => {
                    void controller.select(item);
                  }}
                />
              )}
            />
            <Button
              title="Refresh properties"
              tone="quiet"
              disabled={state.busy}
              onPress={() => {
                void controller.refresh();
              }}
            />
            <Button
              title="Sign out"
              tone="quiet"
              onPress={() => {
                void controller.logout();
              }}
            />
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
                      void controller.select(null);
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
                  <Button
                    title="Sign out"
                    tone="quiet"
                    onPress={() => {
                      void controller.logout();
                    }}
                  />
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
                      disabled={state.busy || !state.runtime}
                      onPress={() => {
                        void controller.command("lifecycle", "", {
                          lifecycle: "shadow",
                        });
                      }}
                    />
                    <Button
                      title="Enable automation"
                      disabled={state.busy || !state.runtime}
                      onPress={() => {
                        void controller.confirm(
                          () =>
                            confirm(
                              "Enable physical automation?",
                              "The edge will control confirmed fixtures when activation checks pass. Manual overrides remain in force.",
                            ),
                          () =>
                            controller.command("lifecycle", "", {
                              lifecycle: "active",
                            }),
                        );
                      }}
                    />
                  </View>
                )}
              </ScrollView>
            )}
            <View style={styles.row}>
              {([["lights", "lights"], ["cameras", "cameras"], ["occupancy", "People"], ["mapping", "Map"]] as const).map(
                ([name, label]) => (
                  <Pressable
                    key={name}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: name === tab }}
                    accessibilityLabel={label}
                    onPress={() => setTab(name)}
                    style={[styles.tab, tab === name && styles.selected]}
                  >
                    <Text style={[styles.tabText, tab === name && styles.selectedText]}>
                      {label}
                    </Text>
                  </Pressable>
                ),
              )}
            </View>
            {controller.mapping.capturing(state.home.id) && tab !== "mapping" && (
              <Button title="Mapping pass active · Return to Map" onPress={() => setTab("mapping")} />
            )}
            {state.commandStatus && tab !== "mapping" &&
              <Text style={styles.status} accessibilityLiveRegion="polite">{state.commandStatus}</Text>}
            {tab === "lights" ? (
              <FlatList
                data={state.runtime?.lights ?? []}
                keyExtractor={(light) => light.id}
                contentContainerStyle={styles.content}
                ListEmptyComponent={
                  <Text style={styles.label}>
                    No managed lights in this snapshot.
                  </Text>
                }
                renderItem={({ item }) => (
                  <View style={styles.card}>
                    <Text style={styles.kicker}>{item.managed === false ? "UNMANAGED" : "LIGHT"} · {item.entity ?? item.id}</Text>
                    <Text style={styles.title}>{item.name}</Text>
                    <Text style={styles.highlight}>
                      Reported: {item.reported} · Desired:{" "}
                      {item.desiredOn ? "on" : "off"}
                    </Text>
                    <Text style={styles.label}>
                      {item.connected ? "Connected" : "Disconnected"} ·{" "}
                      {item.mode} · {item.reason}
                    </Text>
                    <Text style={styles.label}>
                      Zones: {item.zones.join(", ") || "Unassigned"}
                    </Text>
                    <Text style={styles.label}>
                      Last observed: {observation(item.observedAt)}
                    </Text>
                    <View style={styles.row}>
                      {[
                        { label: "Resume Auto", mode: "auto" },
                        { label: "Force On", mode: "forced_on" },
                        { label: "Force Off", mode: "forced_off" },
                      ].map((action) => (
                        <Button
                          key={action.mode}
                          title={action.label}
                          disabled={disabled || item.managed === false}
                          tone={item.mode === action.mode ? "primary" : "quiet"}
                          onPress={() => {
                            void controller.confirm(
                              () => confirm(
                                action.label + " for " + item.name + "?",
                                (item.entity ?? item.id) + " · " + (action.mode === "auto"
                                  ? "Clear the manual override and let automation control this fixture."
                                  : "This overrides automation and can switch the fixture immediately. Choose Resume Auto to release it."),
                              ),
                              () => controller.command("mode", item.id, {mode: action.mode}),
                              false,
                              current => current?.lights.some(light => light.id === item.id &&
                                light.entity === item.entity && light.name === item.name &&
                                light.managed === item.managed && light.mode === item.mode) === true,
                            );
                          }}
                        />
                      ))}
                    </View>
                    <Button
                      title={
                        item.classification === "indoor"
                          ? "Classify as outside"
                          : "Classify as indoor"
                      }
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
                          accessibilityLabel={`Allow inferred outdoor occupancy for ${item.name}`}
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
                  </View>
                )}
              />
            ) : tab === "cameras" ? (
              <FlatList
                data={state.runtime?.cameras ?? []}
                keyExtractor={(camera) => camera.id}
                contentContainerStyle={styles.content}
                ListEmptyComponent={
                  <Text style={styles.label}>
                    No fixed cameras in this snapshot.
                  </Text>
                }
                renderItem={({ item }) => (
                  <View style={styles.card}>
                    <Text style={styles.title}>{item.name}</Text>
                    <Text style={styles.label}>
                      Last report {item.state} ·{" "}
                      {item.calibrated ? "Calibrated" : "Uncalibrated"}
                    </Text>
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
                    <Button
                      title={
                        item.cloudEnabled
                          ? "Disable cloud inference"
                          : "Enable cloud inference"
                      }
                      disabled={state.busy || state.home?.role !== "owner"}
                      onPress={() => {
                        void controller.confirm(
                          () =>
                            item.cloudEnabled
                              ? Promise.resolve(true)
                              : confirm(
                                  "Enable encrypted cloud inference?",
                                  "This allows this camera to send frames off the property for encrypted, memory-only cloud processing.",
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
                    />
                  </View>
                )}
              />
            ) : tab === "occupancy" ? (
              <FlatList
                key={state.home.id}
                data={state.runtime?.sections ?? []}
                keyExtractor={(section) => section.id}
                contentContainerStyle={styles.content}
                ListEmptyComponent={
                  <Text style={styles.label}>
                    No occupancy sections in this snapshot.
                  </Text>
                }
                renderItem={({ item }) => (
                  <Occupancy
                    section={item}
                    disabled={disabled}
                    save={(count, unchanged) => {
                      void controller.confirm(
                        () => confirm(
                          "Correct " + item.name + " to " + count + "?",
                          "The last reported count is " + item.count + ". This queues a correction and can affect automatic lighting.",
                        ),
                        () => controller.command("occupancy", item.id, {count}),
                        false,
                        current => unchanged() && current?.sections.some(section =>
                          section.id === item.id && section.name === item.name && section.count === item.count) === true,
                      );
                    }}
                  />
                )}
              />
            ) : (
              <MappingScreen
                key={state.home.id}
                controller={controller}
                home={state.home}
                runtime={state.runtime}
                disabled={disabled}
              />
            )}
          </View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
function Occupancy({
  section,
  disabled,
  save,
}: {
  section: Runtime["sections"][number];
  disabled: boolean;
  save: (count: number, unchanged: () => boolean) => void;
}) {
  const {name, count, uncertainCount, outdoor, inferred} = section;
  const [value, setValue] = useState(String(count));
  const previousCount = useRef(count);
  const edit = useRef(0);
  const valid = /^\d+$/.test(value) && Number(value) <= 10_000;
  useEffect(() => {
    const previous = previousCount.current;
    previousCount.current = count;
    setValue((current) =>
      current === String(previous) ? String(count) : current,
    );
  }, [count]);
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{name}</Text>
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
      <Field
        label={`Correct count for ${name}`}
        value={value}
        onChange={text => { ++edit.current; setValue(text); }}
        numeric
      />
      {!valid && <Text style={styles.highlight}>Enter a whole number from 0 to 10,000.</Text>}
      <Button
        title={`Reconcile ${name}`}
        disabled={disabled || !valid}
        onPress={() => {
          const reviewed = edit.current;
          save(Number(value), () => reviewed === edit.current);
        }}
      />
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
