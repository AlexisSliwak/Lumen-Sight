jest.mock("../src/live", () => ({ watch: jest.fn(() => jest.fn()) }));
jest.mock("../specs/NativeLumenPlatform", () => ({
  invoke: jest.fn(),
  onCaptureEvent: jest.fn(),
}));
jest.mock("react-native-safe-area-context", () => ({
  SafeAreaView: require("react-native").View,
  SafeAreaProvider: require("react-native").View,
}));
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { ActivityIndicator, Alert, AppState, Dimensions, Linking, ScrollView, Share, Switch, Text, TextInput, StatusBar } from "react-native";
import { checkInterval, defaults, exportPreferences } from "../../shared/preferences";
import { formatMarker, incompatibleBuild, runningNotes } from "../../shared/releases";
import type { AccountOverview } from "../../shared/account";
import { ApiError, UnconfirmedChange } from "../src/api";
import { watch } from "../src/live";
import { mobileVersion, PhoneSettings } from "../src/preferences";
import { SettingsPanel } from "../src/SettingsPanel";
import { DISTRIBUTION } from "../src/config";
import { encode, platform, utf8 } from "../src/platform";
import { parseRuntime, type Runtime, type Home } from "../src/models";
import { Application } from "../src/App";
import { Controller } from "../src/controller";
import { Spool } from "../src/spool";
import type { Platform as PhonePlatform } from "../src/platform";
import { deferred, flush, nativeFixture, runtimeWire } from "./helpers";
test.each(["empty", "unavailable"])("one session progress indicator while storage is %s", async (outcome) => {
  const reading = deferred<null>();
  const controller = new Controller({
    async invoke() { return reading.promise; },
    subscribe() { return () => undefined; },
  }, "https://example.test");
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={controller} />); });
  const indicators = () => renderer?.root.findAllByType(ActivityIndicator);
  expect(indicators()?.map(item => item.props.accessibilityLabel)).toEqual(["Restoring session"]);
  expect(renderer?.root.findAllByType(TextInput)).toHaveLength(0);
  await act(async () => {
    if (outcome === "empty") reading.resolve(null);
    else reading.reject(new Error("Storage unavailable"));
  });
  expect(indicators()).toHaveLength(0);
  expect(controller.getSnapshot().session).toBe("signedOut");
  expect(renderer?.root.findAllByType(TextInput)).toHaveLength(2);
  if (outcome === "unavailable") expect(controller.getSnapshot().error).toBeTruthy();
  await act(async () => { renderer?.unmount(); });
});

test("sign-in inputs have accessible names and password masking", async () => {
  const c = new Controller(
    {
      async invoke() {
        return null;
      },
      subscribe() {
        return () => undefined;
      },
    },
    "https://example.test",
  );
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(<Application controller={c} />);
  });
  const fields = renderer?.root.findAllByType(TextInput);
  expect(fields?.map((field) => field.props.accessibilityLabel)).toEqual([
    "Email",
    "Password",
  ]);
  expect(fields?.[1]?.props.secureTextEntry).toBe(true);
  expect(renderer?.root.findByType(StatusBar).props.barStyle).toBe(
    "dark-content",
  );
  await act(async () => {
    renderer?.unmount();
  });
});

test("failed sign-out exposes a working retry and disables sign-in until cleanup succeeds", async () => {
  const c = new Controller({
    async invoke() { return null; },
    subscribe() { return () => undefined; },
  }, "https://example.test");
  const logout = jest.spyOn(c.api, "logout")
    .mockRejectedValueOnce(new Error("storage unavailable"))
    .mockResolvedValue(true);
  jest.spyOn(c.mapping, "select").mockResolvedValue();
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  await act(async () => { await c.logout(); });
  await act(async () => {
    renderer?.root.findByProps({accessibilityLabel: "Email", secureTextEntry: false}).props.onChangeText("user");
    renderer?.root.findByProps({accessibilityLabel: "Password", secureTextEntry: true}).props.onChangeText("password");
  });
  expect(renderer?.root.findByProps({accessibilityRole: "button", accessibilityLabel: "Sign in"}).props.disabled).toBe(true);
  const retry = renderer?.root.findByProps({accessibilityRole: "button", accessibilityLabel: "Retry sign out"});
  expect(retry?.props.disabled).toBe(false);
  await act(async () => { retry?.props.onPress(); });
  expect(logout).toHaveBeenCalledTimes(2);
  expect(renderer?.root.findAllByProps({accessibilityRole: "button", accessibilityLabel: "Retry sign out"})).toHaveLength(0);
  expect(renderer?.root.findByProps({accessibilityRole: "button", accessibilityLabel: "Sign in"}).props.disabled).toBe(false);
  await act(async () => { renderer?.unmount(); });
});
test("occupancy correction follows a refreshed observed count", async () => {
  const c = new Controller(
    {
      async invoke() {
        return null;
      },
      subscribe() {
        return () => undefined;
      },
    },
    "https://example.test",
  );
  const home: Home = {
    id: "home-a",
    name: "A",
    role: "owner",
    lifecycle: "shadow",
    edgeOnline: true,
  };
  let runtime: Runtime = {
    homeId: "home-a",
    lifecycle: "shadow",
    worldRevision: 1,
    configRevision: 1,
    eventSequence: 1,
    edge: { online: true, state: "online", observedAt: null },
    lights: [],
    cameras: [],
    sections: [
      { id: "room", name: "Room", count: 1, uncertain: false, outdoor: false },
    ],
  };
  jest.spyOn(c.api, "login").mockResolvedValue(null);
  jest.spyOn(c.api, "homes").mockResolvedValue([home]);
  jest.spyOn(c.mapping, "select").mockResolvedValue();
  jest.spyOn(c.api, "runtime").mockImplementation(async () => runtime);
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(<Application controller={c} />);
  });
  await act(async () => {
    await c.login("user", "test");
    await c.select(home);
  });
  await act(async () => {
    renderer?.root
      .findByProps({
        accessibilityRole: "tab",
        accessibilityLabel: "People",
      })
      .props.onPress();
  });
  expect(renderer?.root.findByType(TextInput).props.value).toBe("1");
  runtime = {
    ...runtime,
    eventSequence: 2,
    sections: [
      { id: "room", name: "Room", count: 3, uncertain: false, outdoor: false },
    ],
  };
  await act(async () => {
    await c.refresh();
  });
  expect(renderer?.root.findByType(TextInput).props.value).toBe("3");
  await act(async () => {
    renderer?.root.findByType(TextInput).props.onChangeText("7");
  });
  runtime = {
    ...runtime,
    eventSequence: 3,
    sections: [
      { id: "room", name: "Room", count: 4, uncertain: false, outdoor: false },
    ],
  };
  await act(async () => {
    await c.refresh();
  });
  expect(renderer?.root.findByType(TextInput).props.value).toBe("7");
  await act(async () => {
    renderer?.unmount();
  });
});
test.each([
  ["manager", false, true],
  ["manager", true, false],
  ["owner", false, false],
] as const)(
  "outdoor occupancy switch respects %s role and current %s opt-in",
  async (role, inferred, disabled) => {
    const c = new Controller(
      {
        async invoke() {
          return null;
        },
        subscribe() {
          return () => undefined;
        },
      },
      "https://example.test",
    );
    const home: Home = {
      id: "home-a",
      name: "A",
      role,
      lifecycle: "shadow",
      edgeOnline: true,
    };
    const runtime: Runtime = {
      homeId: "home-a",
      lifecycle: "shadow",
      worldRevision: 1,
      configRevision: 1,
      eventSequence: 1,
      edge: { online: true, state: "online", observedAt: null },
      cameras: [],
      sections: [],
      lights: [
        {
          id: "outside",
          name: "Outside",
          observedAt: null,
          reported: "off",
          desiredOn: false,
          connected: true,
          mode: "auto",
          classification: "outdoor_property",
          inferred,
          zones: [],
          reason: "none",
        },
      ],
    };
    jest.spyOn(c.api, "login").mockResolvedValue(null);
    jest.spyOn(c.api, "homes").mockResolvedValue([home]);
    jest.spyOn(c.mapping, "select").mockResolvedValue();
    jest.spyOn(c.api, "runtime").mockResolvedValue(runtime);
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(<Application controller={c} />);
    });
    await act(async () => {
      await c.login("user", "test");
      await c.select(home);
    });
    await act(async () => {
      renderer?.root.findByProps({accessibilityRole: "tab", accessibilityLabel: "Lights"}).props.onPress();
    });
    expect(
      renderer?.root.findByProps({
        accessibilityLabel: "Allow inferred outdoor occupancy for Outside · outside",
      }).props.disabled,
    ).toBe(disabled);
    await act(async () => {
      renderer?.unmount();
    });
  },
);

test("camera and capture confirmation buttons use scoped controller confirmation", async () => {
  const c = new Controller(
    {
      async invoke() {
        return null;
      },
      subscribe() {
        return () => undefined;
      },
    },
    "https://example.test",
  );
  const home: Home = {
    id: "home-a",
    name: "A",
    role: "owner",
    lifecycle: "shadow",
    edgeOnline: true,
  };
  const runtime: Runtime = {
    homeId: "home-a",
    lifecycle: "shadow",
    worldRevision: 1,
    configRevision: 1,
    eventSequence: 1,
    edge: { online: true, state: "online", observedAt: null },
    lights: [],
    sections: [],
    cameras: [
      {
        id: "camera",
        name: "Camera",
        state: "online",
        calibrated: true,
        observedAt: 1234,
        cloudEnabled: false,
        cloudActive: false,
      },
    ],
  };
  jest.spyOn(c.api, "login").mockResolvedValue(null);
  jest.spyOn(c.api, "homes").mockResolvedValue([home]);
  jest.spyOn(c.mapping, "select").mockResolvedValue();
  jest.spyOn(c.api, "runtime").mockResolvedValue(runtime);
  const scoped = jest.spyOn(c, "confirm").mockResolvedValue();
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(<Application controller={c} />);
  });
  await act(async () => {
    await c.login("user", "test");
    await c.select(home);
  });
  await act(async () => {
    renderer?.root
      .findByProps({ accessibilityRole: "tab", accessibilityLabel: "Cameras" })
      .props.onPress();
  });
  const cameraText = renderer?.root
    .findAllByType(Text)
    .map((node) => node.props.children)
    .flat()
    .join(" ");
  expect(cameraText).toContain(new Date(1234).toLocaleString());
  expect(cameraText).toContain("Not observed");
  await act(async () => {
    renderer?.root
      .findByProps({
        accessibilityRole: "button",
        accessibilityLabel: "Enable cloud inference for Camera · camera",
      })
      .props.onPress();
  });
  expect(scoped).toHaveBeenCalledTimes(1);
  c.mapping.active = "capture-a";
  await act(async () => {
    renderer?.root
      .findByProps({ accessibilityRole: "tab", accessibilityLabel: "Map" })
      .props.onPress();
  });
  await act(async () => {
    renderer?.root
      .findByProps({
        accessibilityRole: "button",
        accessibilityLabel: "Cancel and delete pass",
      })
      .props.onPress();
  });
  expect(scoped).toHaveBeenLastCalledWith(
    expect.any(Function),
    expect.any(Function),
    true,
  );
  await act(async () => {
    renderer?.unmount();
  });
});

test("mapping displays the selected property's queue and clears unrelated pairing drafts and results", async () => {
  const f = nativeFixture();
  const c = new Controller({
    ...f.native,
    invoke: (op, args) => op.startsWith("credentials.") ? Promise.resolve(null) : f.native.invoke(op, args),
  }, "https://example.test");
  const first: Home = {id: "first", name: "First", role: "owner", lifecycle: "shadow", edgeOnline: true};
  const second: Home = {...first, id: "second", name: "Second", role: "viewer"};
  jest.spyOn(c.api, "login").mockResolvedValue(null);
  jest.spyOn(c.api, "homes").mockResolvedValue([first, second]);
  jest.spyOn(c.api, "runtime").mockImplementation(async (id) => ({
    homeId: id, lifecycle: "shadow", worldRevision: 0, configRevision: 0, eventSequence: 0,
    edge: {online: true, state: "online", observedAt: null}, cameras: [], lights: [], sections: [],
  }));
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  await act(async () => { await c.login("owner@example.test", "password"); await c.select(first); });
  const pass = await c.mapping.spool.start(first.id);
  await c.mapping.spool.append(pass.capture_id, "frame", 0, Uint8Array.of(1), {});
  await c.mapping.spool.finish(pass.capture_id);
  c.mapping.detail = "First property's reconstruction result";
  await act(async () => {
    renderer?.root.findByProps({ accessibilityRole: "tab", accessibilityLabel: "Map" }).props.onPress();
  });
  const count = () => renderer?.root.findAllByType(Text).find(node =>
    Array.isArray(node.props.children) && node.props.children[0] === "Encrypted pending frames: ",
  )?.props.children[1];
  const inputs = () => renderer?.root.findAllByType(TextInput) ?? [];
  expect(count()).toBe(1);
  await act(async () => {
    inputs()[0]?.props.onChangeText("https://first.test");
    inputs()[1]?.props.onChangeText("ABCD-EFGH");
  });
  expect(inputs().map(field => field.props.value)).toEqual(["https://first.test", "ABCD-EFGH"]);
  await act(async () => { await c.select(second); });
  expect(inputs()).toHaveLength(0);
  expect(renderer?.root.findAllByProps({accessibilityLabel:"Pair local edge"})).toHaveLength(0);
  expect(count()).toBe(0);
  expect(c.mapping.detail).toBe("");
  await act(async () => { await c.select({...second, role:"manager"}); });
  expect(inputs().map(field => field.props.value)).toEqual(["", ""]);
  expect(count()).toBe(0);
  expect(c.mapping.detail).toBe("");
  expect(c.mapping.spool.pending).toBe(1);
  await act(async () => { renderer?.unmount(); });
});

test.each(["keep", "equivalent", "replace"])("a saved coordinator stays explicit during an address edit · %s", async choice => {
  const origin = "https://old.test";
  const write = deferred<null>();
  let delayWrite = false;
  const c = new Controller({
    async invoke(operation, args) {
      if (delayWrite && operation === "credentials.write" && args?.key === "lumen_coordinator") return write.promise;
      return null;
    },
    subscribe() { return () => undefined; },
  }, origin);
  const oldLogin = jest.spyOn(c.api, "login").mockResolvedValue("challenge");
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  const input = (label: string) => renderer?.root.findAllByType(TextInput)
    .find(field => field.props.accessibilityLabel === label);
  const button = (label: string) => renderer?.root.findByProps({accessibilityRole: "button", accessibilityLabel: label});
  const press = async (label: string) => {
    expect(button(label)?.props.disabled).toBe(false);
    await act(async () => { button(label)?.props.onPress(); });
  };
  const enter = async (label: string, value: string) => {
    await act(async () => { input(label)?.props.onChangeText(value); });
  };
  await enter("Email", "operator@example.test");
  await enter("Password", "old secret");
  expect(button("Sign in")?.props.disabled).toBe(false);
  await press("Change coordinator");
  await enter("HTTPS address", "https://new.test");
  expect(button("Sign in")?.props.disabled).toBe(true);
  expect(input("Password")?.props).toMatchObject({editable: false, value: ""});
  expect(JSON.stringify(renderer?.toJSON())).toContain(origin);
  if (choice === "keep") {
    await press("Keep current address");
  } else if (choice === "equivalent") {
    await enter("HTTPS address", origin + "/");
    await press("Use this coordinator");
  } else {
    await enter("HTTPS address", "http://new.test");
    await press("Use this coordinator");
    expect(input("HTTPS address")?.props.value).toBe("http://new.test");
    expect(c.getSnapshot().error).toMatch(/HTTPS/);
    expect(input("Password")?.props.editable).toBe(false);
    await enter("HTTPS address", "https://new.test");
    delayWrite = true;
    await press("Use this coordinator");
    expect(input("HTTPS address")?.props.editable).toBe(false);
    expect(button("Keep current address")?.props.disabled).toBe(true);
    await act(async () => { write.reject(new Error("Storage unavailable")); });
    expect(input("HTTPS address")?.props.value).toBe("https://new.test");
    expect(c.api.origin).toBe(origin);
    expect(button("Sign in")?.props.disabled).toBe(true);
    delayWrite = false;
    await press("Use this coordinator");
  }
  expect(input("HTTPS address")).toBeUndefined();
  expect(c.api.origin).toBe(choice === "replace" ? "https://new.test" : origin);
  expect(input("Email")?.props.value).toBe("operator@example.test");
  expect(input("Password")?.props).toMatchObject({editable: true, value: ""});
  expect(oldLogin).not.toHaveBeenCalled();
  const login = choice === "replace" ? jest.spyOn(c.api, "login").mockResolvedValue("challenge") : oldLogin;
  await enter("Password", "confirmed secret");
  await press("Sign in");
  expect(login).toHaveBeenCalledWith("operator@example.test", "confirmed secret");
  if (choice === "replace") expect(oldLogin).not.toHaveBeenCalled();
  await act(async () => { renderer?.unmount(); });
});

test("a release without a public host requires an HTTPS coordinator and clears the previous password", async () => {
  const c = new Controller({
    async invoke() { return null; },
    subscribe() { return () => undefined; },
  },"https://control.example.invalid");
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  const fields = () => renderer?.root.findAllByType(TextInput) ?? [];
  const button = (label:string) => renderer?.root.findByProps({accessibilityRole:"button",accessibilityLabel:label});
  expect(fields().map(field => field.props.accessibilityLabel)).toEqual(["HTTPS address","Email","Password"]);
  expect(fields()[0]?.props).toMatchObject({value: "", inputMode: "url"});
  expect(button("Use this coordinator")?.props.disabled).toBe(true);
  await act(async () => {
    fields()[0]?.props.onChangeText("https://home.test/lighting/");
    fields()[1]?.props.onChangeText("user");
    fields()[2]?.props.onChangeText("old");
  });
  expect(button("Sign in")?.props.disabled).toBe(true);
  await act(async () => { button("Settings")?.props.onPress(); });
  expect(fields()[0]?.props.value).toBe("https://home.test/lighting/");
  await act(async () => { button("Done · Close settings")?.props.onPress(); });
  expect(fields().map(field => field.props.value)).toEqual(["https://home.test/lighting/", "user", ""]);
  await act(async () => { fields()[2]?.props.onChangeText("old"); });
  await act(async () => { button("Use this coordinator")?.props.onPress(); });
  expect(c.api.origin).toBe("https://home.test/lighting");
  expect(fields().map(field => field.props.value)).toEqual(["user",""]);
  expect(button("Sign in")?.props.disabled).toBe(true);
  await act(async () => { renderer?.unmount(); });
});

test("the phone displays requested and effective operation, camera health, permission and mixed occupancy", async () => {
  const c = new Controller({
    async invoke() { return null; },
    subscribe() { return () => undefined; },
  },"https://example.test");
  const home: Home = {id:"a",name:"Hall",role:"owner",lifecycle:"shadow",edgeOnline:true};
  const now = Date.now();
  jest.spyOn(c.api,"login").mockResolvedValue(null);
  jest.spyOn(c.api,"homes").mockResolvedValue([home]);
  jest.spyOn(c.mapping,"select").mockResolvedValue();
  jest.spyOn(c.api,"runtime").mockResolvedValue({
    homeId:"a",lifecycle:"shadow",lifecycleStatus:"queued",applied:"active",appliedRevision:5,
    worldRevision:3,configRevision:6,eventSequence:42,
    edge:{online:true,observedAt:now,expiresAt:now+60_000,state:"online"},
    lights:[],
    cameras:[{id:"entry",name:"Entry",state:"online",observedAt:null,healthAt:now,
      calibrated:true,cloudEnabled:true,cloudActive:null}],
    sections:[{id:"hall",name:"Hall",count:3,uncertainCount:1,uncertain:true,
      coverage:"partial",coverageUncertain:true,inferred:false,outdoor:false}],
  });
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  await act(async () => { await c.login("user","test"); await c.select(home); });
  const controls = renderer?.root.findAllByProps({accessibilityRole:"button",accessibilityLabel:"Property controls"})[0];
  if (controls) await act(async () => { controls.props.onPress(); });
  const text = () => renderer?.root.findAllByType(Text).map(node => node.props.children).flat().join("").replace(/\s+/g," ");
  expect(text()).toContain("Requested shadow · queued");
  expect(text()).toContain("Last applied active · config 5");
  const open = async (label:string) => act(async () => {
    renderer?.root.findByProps({accessibilityRole:"tab",accessibilityLabel:label}).props.onPress();
  });
  await open("Cameras");
  expect(text()).toContain("Cloud permission enabled · Processing unconfirmed");
  expect(text()).toContain("Last frame Not observed");
  expect(text()).toContain("Last health report " + new Date(now).toLocaleString().replace(/\s+/g, " "));
  await open("People");
  expect(text()).toContain("3 people · 1 uncertain");
  expect(text()).toContain("Coverage partial (uncertain)");
  expect(text()).toContain("Inferred occupancy disabled");
  await act(async () => { renderer?.unmount(); });
});

test.each(["removed", "viewer"] as const)("a failed camera stop remains actionable after access is %s", async access => {
  const f = nativeFixture();
  let stopFails = false;
  const shutdown = deferred<void>();
  const c = new Controller({
    ...f.native,
    async invoke(op, args) {
      if (op.startsWith("credentials.")) return null;
      if (op === "capture.stopPass") {
        if (stopFails) throw new Error("private bridge failure");
        return shutdown.promise;
      }
      return f.native.invoke(op, args);
    },
  }, "https://example.test");
  const home: Home = {id:"a", name:"Hall", role:"owner", lifecycle:"draft", edgeOnline:true};
  const runtime: Runtime = {
    homeId:home.id, home, lifecycle:"draft", worldRevision:0, configRevision:0, eventSequence:0,
    edge:{online:false,state:"offline",observedAt:null}, lights:[], cameras:[], sections:[],
  };
  jest.spyOn(c.api, "login").mockResolvedValue(null);
  jest.spyOn(c.api, "homes").mockResolvedValue([home]);
  const read = jest.spyOn(c.api, "runtime").mockResolvedValue(runtime);
  jest.spyOn(c.mapping, "access").mockResolvedValue({origin:"https://edge.test",token:"test"});
  jest.spyOn(c.mapping, "sync").mockResolvedValue();
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  await act(async () => { await c.login("user", "test"); await c.select(home); await c.capture("start"); });
  const id = c.mapping.active;
  if (!id) throw new Error("Missing pass");
  const send = (sequence: number) => f.emit({type:"frame", capture_id:id, frame_id:"frame-" + sequence,
    sequence, rgb_bytes:"YQ==", timestamp_ns:10 + sequence, metadata:{}});
  await act(async () => { send(0); });
  expect(c.mapping.spool.pending).toBe(1);
  if (access === "removed")
    read.mockRejectedValue(ApiError.response(403, '{"error":{"code":"forbidden"}}'));
  else read.mockResolvedValue({...runtime, home:{...home, role:"viewer"}});
  stopFails = true;
  await act(async () => { await c.refresh(); });
  expect(c.getSnapshot().home?.role).toBe(access === "removed" ? undefined : "viewer");
  expect(c.mapping.capturing(home.id)).toBe(false);
  await act(async () => { send(1); });
  expect(c.mapping.spool.pending).toBe(1);
  const retry = () => renderer?.root.findByProps({accessibilityRole:"button", accessibilityLabel:"Retry camera stop"});
  const display = () => renderer?.root.findAllByType(Text).flatMap(n => n.props.children).join("");
  expect(display()).toMatch(/close the app to release the camera/i);
  expect(display()).not.toMatch(/private bridge failure|Return to Map/);
  await act(async () => { retry()?.props.onPress(); });
  expect(retry()?.props.disabled).toBe(false);
  stopFails = false;
  await act(async () => { retry()?.props.onPress(); });
  expect(display()).not.toMatch(/Retry camera stop|Mapping could not change access/);
  expect(display()).toContain("Stopping camera");
  await act(async () => { shutdown.resolve(); });
  expect(c.mapping.active).toBeNull();
  expect(c.mapping.passes(home.id)).toMatchObject([{pending_frames:1, state:"interrupted"}]);
  expect(c.mapping.available).toBe(false);
  expect(display()).not.toMatch(/Retry camera stop|Stopping camera|Return to Map|Mapping could not change access/);
  expect(c.getSnapshot().home?.role).toBe(access === "removed" ? undefined : "viewer");
  await act(async () => { renderer?.unmount(); });
});

test("the current pass can be cancelled before native tracking supplies a frame", async () => {
  const f = nativeFixture();
  const starting = deferred<void>(), nativeStart = deferred<void>();
  const c = new Controller({
    ...f.native,
    async invoke(op, args) {
      if (op.startsWith("credentials.")) return null;
      if (op === "capture.startPass") {
        starting.resolve();
        return nativeStart.promise;
      }
      if (op === "capture.cancelPass") nativeStart.reject(new Error("cancelled"));
      return f.native.invoke(op,args);
    },
  }, "https://example.test");
  const home:Home = {id:"a",name:"Hall",role:"owner",lifecycle:"draft",edgeOnline:true};
  jest.spyOn(c.api,"login").mockResolvedValue(null);
  jest.spyOn(c.api,"homes").mockResolvedValue([home]);
  jest.spyOn(c.api,"runtime").mockResolvedValue({
    homeId:"a",lifecycle:"draft",worldRevision:0,configRevision:0,eventSequence:0,
    edge:{online:false,state:"offline",observedAt:null},lights:[],cameras:[],sections:[],
  });
  jest.spyOn(c.mapping,"checkCapabilities").mockResolvedValue();
  jest.spyOn(c.mapping,"access").mockResolvedValueOnce({origin:"https://edge.test",token:"test"});
  let renderer:ReactTestRenderer | undefined;
  await act(async () => { renderer = create(<Application controller={c} />); });
  await act(async () => { await c.login("user","test"); await c.select(home); });
  await act(async () => {
    renderer?.root.findByProps({accessibilityRole:"tab",accessibilityLabel:"Map"}).props.onPress();
  });
  let start:Promise<void> | undefined;
  await act(async () => {
    start = c.capture("start");
    await starting.promise;
  });
  const button = () => renderer?.root.findByProps({
    accessibilityRole:"button",accessibilityLabel:"Cancel and delete pass",
  });
  expect(c.getSnapshot().busy).toBe(true);
  expect(button()?.props.disabled).toBe(false);
  expect(renderer?.root.findByProps({accessibilityRole:"button",accessibilityLabel:"Forget local pairing"}).props.disabled).toBe(true);
  await act(async () => {
    renderer?.root.findByProps({accessibilityRole:"tab",accessibilityLabel:"Lights"}).props.onPress();
  });
  const back = renderer?.root.findByProps({accessibilityRole:"button",accessibilityLabel:"Mapping pass active · Return to Map"});
  expect(back?.props.disabled).toBe(false);
  await act(async () => { back?.props.onPress(); });
  expect(button()?.props.disabled).toBe(false);
  await act(async () => {
    renderer?.root.findByProps({accessibilityRole:"tab",accessibilityLabel:"Lights"}).props.onPress();
    renderer?.root.findAllByProps({accessibilityRole:"button",accessibilityLabel:"Property controls"})[0]?.props.onPress();
  });
  await act(async () => { renderer?.root.findByProps({accessibilityRole:"button",accessibilityLabel:"Properties"}).props.onPress(); });
  expect(c.getSnapshot().home?.id).toBe("a");
  expect(button()?.props.disabled).toBe(false);
  await act(async () => { await c.capture("cancel"); await start; });
  expect(c.mapping.active).toBeNull();
  expect(c.mapping.passes("a")).toEqual([]);
  expect(button()?.props.disabled).toBe(true);
  await act(async () => { renderer?.unmount(); });
});

async function settingsFixture(saved = new Map<string, string>(), device?: PhonePlatform) {
  const controller = new Controller({
    async invoke(op, args = {}) {
      if (op === 'credentials.read') return saved.get(String(args.key)) ?? null;
      if (op === 'credentials.write') saved.set(String(args.key), String(args.value));
      if (op === 'credentials.delete') saved.delete(String(args.key));
      if (device && !op.startsWith('credentials.')) return device.invoke(op,args);
      return null;
    },
    subscribe: device?.subscribe ?? (() => () => undefined),
  }, 'https://example.test');
  const render = async () => {
    let instance: ReactTestRenderer | undefined;
    const prior = AppState.currentState;
    AppState.currentState = 'active';
    try {
      await act(async () => { instance = create(<Application controller={controller}/>); });
    } finally { AppState.currentState = prior; }
    if (!instance) throw new Error('Missing renderer');
    return instance;
  };
  const renderer = await render();
  const press = async (accessibilityLabel: string) => {
    const button = renderer.root.findByProps({accessibilityRole: 'button', accessibilityLabel});
    expect(button.props.disabled).not.toBe(true);
    await act(async () => { button.props.onPress(); });
  };
  const text = () => renderer.root.findAllByType(Text).map(c => c.props.children).flat().join(' ');
  return {controller, renderer, saved, press, text};
}

async function propertyFixture() {
  const fixture = await settingsFixture();
  const {controller: c, renderer, press} = fixture;
  const home: Home = {id: 'a', name: 'Main house', role: 'owner', lifecycle: 'shadow', edgeOnline: true};
  const light: Runtime['lights'][number] = {
    id: 'lamp', name: 'Desk lamp', entity: 'light.desk', mode: 'auto', managed: true, connected: true,
    reported: 'off', desiredOn: false, observedAt: null, classification: 'indoor', inferred: false, zones: [], reason: 'none',
  };
  const room = {id: 'room', name: 'Study', count: 2, uncertain: false, outdoor: false};
  const runtime: Runtime = {
    homeId: home.id, lifecycle: 'shadow', eventSequence: 1, configRevision: 7, worldRevision: 2,
    edge: {online: true, observedAt: Date.now(), expiresAt: Date.now() + 60_000, state: 'online'},
    cameras: [], lights: [light], sections: [room],
  };
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([home]);
  jest.spyOn(c.api, 'runtime').mockResolvedValue(runtime);
  jest.spyOn(c.mapping, 'select').mockResolvedValue();
  const write = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  await press('No thanks');
  await act(async () => { await c.login('user', 'password'); await c.select(home); });
  const tab = async (accessibilityLabel: string) => act(async () => {
    renderer.root.findByProps({accessibilityRole: 'tab', accessibilityLabel}).props.onPress();
  });
  return {...fixture, write, light, runtime, room, tab};
}

test('property search disambiguates names and handles a shrinking or unavailable catalog', async () => {
  const {controller: c, renderer, press, text} = await settingsFixture();
  const first: Home = {id:'north', name:'Main house', role:'owner', lifecycle:'shadow', edgeOnline:true};
  const second = {...first, id:'south', edgeOnline:false};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValueOnce([first, second])
    .mockResolvedValueOnce([first]).mockRejectedValueOnce(new Error('Offline'));
  const select = jest.spyOn(c,'select').mockResolvedValue();
  try {
    await act(async () => { await c.login('user','password'); });
    const field = () => renderer.root.findByProps({accessibilityLabel:'Search properties'});
    await act(async () => { field().props.onChangeText(' SOUTH '); });
    expect(text()).toContain('1 of 2 properties');
    expect(text()).not.toContain('north');
    await press('Main house · owner · last check offline · south');
    expect(select).toHaveBeenCalledWith(second);
    await press('Refresh properties');
    expect(text()).toContain('No matching properties.');
    await press('Clear search');
    expect(text()).toContain('north');
    expect(text()).not.toContain('south');
    await press('Refresh properties');
    expect(text()).toContain('Last known properties');
    expect(text()).toContain('north');
    expect(text()).not.toContain('No properties are available');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Home finds fixtures by entity, assigned zone or ID and opens the exact camera or section', async () => {
  const {renderer, runtime, light, room, press, tab, text, write} = await propertyFixture();
  const camera: Runtime['cameras'][number] = {id:'cam-2',name:'Desk',state:'online',calibrated:true,
    observedAt:Date.now(),cloudEnabled:false,cloudActive:null};
  const zoneLight: Runtime['lights'][number] = {...light, zones:[
    {id:'zone-a',name:'Writing nook',transition:'turning_on',reasons:['direct_visibility']},
    {id:'zone-b',name:'Coffee',transition:'pending_off',reasons:[]},
    {id:'zone-c',name:'zone-c'},
  ]};
  const updated = {...runtime, eventSequence:2, cameras:[camera], sections:[{...room,name:'Desk'}],
    lights:[{...light,id:'other',entity:'light.other',connected:false},zoneLight]};
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](updated); });
    const search = async (term:string) => act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Search this property'}).props.onChangeText(term);
    });
    await search('no match');
    expect(text()).toContain('No matching results.');
    expect(text()).not.toContain('Desk lamp · Disconnected');
    await press('Clear search');
    expect(text()).toContain('Desk lamp · Disconnected');
    for (const query of ['LIGHT.Desk',' zone-B ', 'writing NOOK']) {
      await search(query);
      expect(text()).toContain('Light · Desk lamp · light.desk');
      expect(text()).not.toContain('light.other');
    }
    await press('Light · Desk lamp · light.desk');
    expect(text().indexOf('light.desk')).toBeLessThan(text().indexOf('light.other'));
    expect(text()).toContain('Writing nook · zone-a · Turning on · direct visibility');
    expect(text()).toContain('Coffee · zone-b · Pending off');
    expect(text()).toContain('zone-c · No reading');
    await tab('Home');
    await search('desk');
    await press('Camera · Desk · cam-2');
    expect(text()).toContain('Last report');
    await tab('Home');
    await search('ROOM');
    await press('Section · Desk · room');
    expect(text()).toContain('Reconcile Desk');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Zone activity follows exact assignments, pending off and missing reports through a live change', async () => {
  const {renderer, press, text, write, tab} = await propertyFixture();
  const light = {mode:'auto', connected:true, desired_on:false, reported:'off', inferred_occupancy_eligible:false};
  const zones = [
    {id:'east',name:'Reading',transition:'pending_off',reasons:['direct_visibility']},
    {id:'west',name:'Reading',transition:'turning_on',reasons:['blind_occupancy']},
    {id:'porch',name:'Porch',transition:'off'},
    {id:'hall',name:'Stairwell',transition:'on'},
  ];
  const lights = [
    {...light,id:'desk',name:'Desk lamp',zone_ids:['east','west','east']},
    {...light,id:'shelf',name:'Bookshelf',zone_ids:['east','missing']},
    {...light,id:'sofa',name:'Sofa lamp',zone_ids:['west']},
    {...light,id:'legacy',name:'Old light',zone_names:['Reading','east']},
  ];
  const snapshot = (sequence:number, reports:unknown[], fixtures:unknown[]) => parseRuntime(runtimeWire({
    home_id:'a', world_revision:2, config_revision:7,event_sequence:sequence,
    edge:{online:true,state:'online',lease_expires_at:Date.now()+60_000},zones:reports,lights:fixtures,
  }));
  const listener = jest.mocked(watch).mock.lastCall;
  try {
    await act(async () => { listener?.[2](snapshot(2,zones,lights)); listener?.[3]('Live'); });
    await press('Zone activity');
    expect(text()).toContain('2 active · 1 without a reading');
    expect(text()).toContain('Reading · east · Pending off · direct visibility');
    expect(text()).toContain('Reading · west · Turning on · blind occupancy');
    expect(text()).toContain('missing · No reading');
    expect(text()).toContain('Stairwell · hall · On');
    expect(text()).toContain('No lights linked by ID');
    await press('Show active only');
    expect(text()).not.toMatch(/Turning on|Porch|missing/);
    expect(text()).toContain('Pending off');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Search zones'}).props.onChangeText('east READING');
    });
    expect(text()).not.toContain('Stairwell');
    await press('View lights for Reading · east');
    expect(text()).toContain('Desk lamp');
    expect(text()).toContain('Bookshelf');
    expect(text()).not.toMatch(/Sofa lamp|Old light/);
    expect(text().match(/Force On/g)).toHaveLength(2);
    await act(async () => { listener?.[2](snapshot(3,zones.slice(1),lights.slice(1))); });
    expect(text()).toContain('east · No reading');
    expect(text()).not.toContain('Desk lamp');
    expect(text()).toContain('Bookshelf');
    await act(async () => { listener?.[3]('Live updates paused'); });
    expect(text()).toContain('Last known readings');
    await press('Back to zones');
    expect(renderer.root.findByProps({accessibilityLabel:'Search zones'}).props.value).toBe('east READING');
    expect(text()).toContain('No matching zones.');
    await press('Clear search');
    expect(text()).toContain('Stairwell');
    expect(text()).toContain('Last known readings');
    await press('Show all zones');
    await press('View lights for east');
    await act(async () => { listener?.[2](snapshot(4,zones.slice(1),lights.slice(2))); });
    expect(text()).toContain('This zone is no longer in the snapshot.');
    expect(text()).not.toContain('Sofa lamp');
    await press('Show all lights');
    expect(text()).toContain('Sofa lamp');
    await tab('Home');
    await press('Back to overview');
    expect(text()).toContain('Property overview');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Home can inspect an unassigned zone, preserve a search and forget it on property change', async () => {
  const {controller:c, renderer, press, text, tab, write, runtime} = await propertyFixture();
  const value = parseRuntime(runtimeWire({
    home_id:'a',world_revision:2,config_revision:7,zones:[{id:'front',name:'Entrance',transition:'on'}],
  }));
  const search = () => renderer.root.findByProps({accessibilityLabel:'Search this property'});
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](value); });
    expect(text()).not.toContain('Set up this property');
    await act(async () => { search().props.onChangeText('Front ENTRANCE'); });
    await press('Zone · Entrance · front');
    expect(text()).toContain('Entrance · front · On');
    expect(text()).toContain('No lights linked by ID');
    expect(text()).not.toContain('Force On');
    await press('Back to search');
    expect(search().props.value).toBe('Front ENTRANCE');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:5}); });
    expect(text()).toContain('No matching results.');
    await act(async () => { search().props.onChangeText('DESK lamp'); });
    await press('Light · Desk lamp · light.desk');
    await tab('Home');
    expect(search().props.value).toBe('DESK lamp');
    const other:Home = {id:'b',name:'Cottage',role:'viewer',lifecycle:'shadow',edgeOnline:true};
    jest.mocked(c.api.runtime).mockResolvedValue({...runtime,homeId:other.id,home:other});
    await act(async () => { await c.select(other); });
    expect(search().props.value).toBe('');
    expect(text()).not.toContain('Search results');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a Viewer can inspect an unreported zone by linked light without gaining controls or carrying filters to another property', async () => {
  const {controller:c, renderer, press, text, tab, write, runtime, light} = await propertyFixture();
  const viewer:Home = {id:'a',name:'Main house',role:'viewer',lifecycle:'shadow',edgeOnline:true};
  const reading = {...runtime,home:viewer,lights:[{...light,zones:[{id:'corner',name:'Reading nook'}]}]};
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](reading); });
    await press('Zone activity');
    expect(text()).toContain('0 active · 1 without a reading');
    await press('Show active only');
    expect(text()).toContain('No zones reported active.');
    await press('Show all zones');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Search zones'}).props.onChangeText('light.desk nook');
    });
    await press('View lights for Reading nook · corner');
    expect(text()).toContain('Desk lamp');
    expect(text()).toContain('No reading');
    expect(text()).not.toMatch(/Force On|Force Off|Resume Auto|Classify as/);
    const other = {...viewer,id:'b',name:'Guest house'};
    jest.mocked(c.api.runtime).mockResolvedValue({...runtime,home:other,homeId:other.id,
      lights:[{...light,name:'West wall'}]});
    await act(async () => { await c.select(other); });
    expect(text()).toContain('West wall');
    expect(text()).not.toMatch(/Reading nook|Back to zones/);
    await tab('Home');
    expect(text()).toContain('Property overview');
    expect(text()).not.toContain('Zone activity');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Home pins follow live readings by kind and ID, show missing items and never send a command', async () => {
  const {renderer, runtime, light, room, press, tab, text, write, saved} = await propertyFixture();
  const camera: Runtime['cameras'][number] = {
    id:'lamp',name:'Desk lamp',state:'online',calibrated:true,eyeCalibrated:true,
    observedAt:Date.now(),cloudEnabled:false,cloudActive:null,
  };
  const report = {...runtime, eventSequence:2, cameras:[camera], sections:[{...room, id:'lamp'}],
    lights:[{...light,id:'other',entity:'light.other',connected:false},light]};
  const stream = jest.mocked(watch).mock.lastCall;
  const before = new Map(saved);
  try {
    await act(async () => { stream?.[2](report); stream?.[3]('Live'); });
    await tab('Lights');
    await press('Pin to Home · Light · Desk lamp · light.desk');
    await tab('Cameras');
    await press('Pin to Home · Camera · Desk lamp · lamp');
    await tab('People');
    await press('Pin to Home · Section · Study · lamp');
    await tab('Home');
    expect(text()).toContain('Pinned · 3 of 6');
    expect(text()).toContain('Reported off · Desired off');
    expect(text()).toContain('Last report online');
    expect(text()).toContain('2 counted');
    await act(async () => {
      stream?.[2]({...report,eventSequence:3,lights:[{...light,name:'Reading light',reported:'on',desiredOn:true}],
        sections:[{...room, id:'lamp', count:4, uncertainCount:1}], cameras:[]});
      stream?.[3]('Live updates paused');
    });
    expect(text()).toContain('Last known readings');
    expect(text()).toContain('Reading light');
    expect(text()).toContain('Reported on · Desired on');
    expect(text()).toContain('4 counted · 1 uncertain');
    expect(text()).toContain('Camera · lamp');
    expect(text()).toContain('No longer in this snapshot');
    expect(text()).not.toMatch(/Desk lamp|Last report online/);
    await press('Unpin · Camera · lamp');
    expect(text()).toContain('Pinned · 2 of 6');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Search this property'}).props.onChangeText('not-present');
    });
    expect(text()).not.toContain('Pinned ·');
    await press('Clear search');
    await press('Unpin · Section · Study · lamp');
    await act(async () => { stream?.[2]({...report,eventSequence:4}); });
    await press('Light · Desk lamp · light.desk\nReported off · Desired off · Auto');
    expect(text().indexOf('light.desk')).toBeLessThan(text().indexOf('light.other'));
    await press('Unpin · Light · Desk lamp · light.desk');
    await tab('Home');
    expect(text()).not.toContain('Pinned ·');
    expect(saved).toEqual(before);
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a light pin stays with its original entity when a live update rebinds the fixture ID', async () => {
  const {renderer, runtime, light, press, tab, text, write} = await propertyFixture();
  const stream = jest.mocked(watch).mock.lastCall;
  const replacement = {...light,name:'Spare lamp',entity:'light.spare'};
  const button = (accessibilityLabel:string) =>
    renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel});
  try {
    await tab('Lights');
    const oldPin = button('Pin to Home · Light · Desk lamp · light.desk').props.onPress;
    await press('Pin to Home · Light · Desk lamp · light.desk');
    await tab('Home');
    const oldPress = button('Light · Desk lamp · light.desk\nReported off · Desired off · Auto').props.onPress;
    await act(async () => {
      stream?.[2]({...runtime,eventSequence:2,lights:[replacement]});
      oldPress();
    });
    expect(text()).toContain('Light · lamp · light.desk\nNo longer in this snapshot');
    expect(text()).not.toContain('Spare lamp');
    await tab('Lights');
    const pin = button('Pin to Home · Light · Spare lamp · light.spare').props.onPress;
    await act(async () => { pin(); pin(); });
    await tab('Home');
    expect(text()).toContain('Pinned · 2 of 6');
    await press('Unpin · Light · lamp · light.desk');
    await act(async () => { oldPin(); });
    expect(text()).toContain('Pinned · 1 of 6');
    expect(text()).not.toContain('light.desk');
    await press('Light · Spare lamp · light.spare\nReported off · Desired off · Auto');
    const other = {...light,id:'other',entity:'light.other',connected:false};
    await act(async () => { stream?.[2]({...runtime,eventSequence:3,lights:[other,replacement]}); });
    expect(text().indexOf('light.spare')).toBeLessThan(text().indexOf('light.other'));
    await act(async () => { stream?.[2]({...runtime,eventSequence:4,lights:[other,light]}); });
    expect(text().indexOf('light.other')).toBeLessThan(text().indexOf('light.desk'));
    await tab('Home');
    await press('Unpin · Light · lamp · light.spare');
    expect(text()).not.toContain('Pinned ·');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Viewer pins are bounded, removable and scoped to the current property visit and access', async () => {
  const {controller:c,renderer, runtime, light, press, tab, text, write} = await propertyFixture();
  const viewer: Home = {id:'a',name:'Main house',role:'viewer',lifecycle:'shadow',edgeOnline:true};
  const lights = Array.from({length:7},(_,n) => ({...light,id:String(n),name:'Ceiling',entity:'light.'+n}));
  const data = {...runtime,home:viewer,lights};
  const pin = (n:number) => 'Pin to Home · Light · Ceiling · light.' + n;
  jest.mocked(c.api.runtime).mockResolvedValue(data);
  try {
    await act(async () => { await c.select(viewer); });
    await tab('Lights');
    expect(text()).not.toContain('Force On');
    for (let i=0;i<6;i++) await press(pin(i));
    expect(renderer.root.findByProps({accessibilityLabel:'Home pins full · Light · Ceiling · light.6',
      accessibilityRole:'button'}).props.disabled).toBe(true);
    const stream = jest.mocked(watch).mock.lastCall;
    await act(async () => {
      stream?.[2]({...data,eventSequence:2,lights:lights.map(item => item.id === '3' ? {...item,entity:undefined} : item)});
    });
    expect(renderer.root.findByProps({accessibilityLabel:'Home pins full · Light · Ceiling · 3',
      accessibilityRole:'button'}).props.disabled).toBe(true);
    await tab('Home');
    expect(text()).toContain('Pinned · 6 of 6');
    expect(text()).toContain('Light · 3 · light.3\nNo longer in this snapshot');
    await act(async () => { stream?.[2]({...data,eventSequence:3}); });
    expect(text()).not.toContain('No longer in this snapshot');
    await press('Unpin · Light · Ceiling · light.3');
    await tab('Lights');
    await press(pin(6));
    await press('Settings');
    await press('Done · Close settings');
    await tab('Home');
    expect(text()).toContain('Pinned · 6 of 6');
    expect(text()).toContain('light.6');
    await act(async () => { await c.select(null); await c.select(viewer); });
    expect(text()).not.toContain('Pinned ·');
    await tab('Lights');
    await press(pin(0));
    await tab('Home');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...data,home:{...viewer,role:'manager'}}); });
    expect(text()).not.toContain('Pinned ·');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a pinned zone follows exact assignments, distinguishes a missing report and opens its own linked lights', async () => {
  const {renderer, press, text, write} = await propertyFixture();
  const light = {mode:'auto',connected:true,desired_on:false,reported:'off',inferred_occupancy_eligible:false};
  const zone = {id:'area',name:'Reading',transition:'on',reasons:['direct_visibility']};
  const second = {id:'other',name:'Reading',transition:'off'};
  const report = (event_sequence:number, zones:unknown[], remove = false) => act(async () => {
    const runtime = parseRuntime(runtimeWire({home_id:'a',world_revision:2,config_revision:7,event_sequence,zones,
      edge:{online:true,state:'online',lease_expires_at:Date.now()+60_000},
      lights:[{...light,id:'one',name:'Lamp A',zone_ids:remove ? [] : ['area']},
        {...light,id:'two',name:'Lamp B',zone_ids:['other']}] }));
    jest.mocked(watch).mock.lastCall?.[2](runtime);
  });
  try {
    await report(2,[zone,second]);
    await press('Zone activity');
    await press('Pin to Home · Zone · Reading · area');
    await press('Back to overview');
    await press('Zone · Reading · area · On · direct visibility');
    expect(text()).toContain('Lamp A');
    expect(text()).not.toContain('Lamp B');
    await press('Back to overview');
    await report(3,[second]);
    expect(text()).toContain('Zone · area · No reading');
    expect(text()).not.toContain('No longer in this snapshot');
    await report(4,[second],true);
    expect(text()).toContain('No longer in this snapshot');
    await press('Unpin · Zone · area');
    expect(text()).not.toContain('Pinned ·');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('count edits survive other tabs and Settings, track live counts offscreen and end with the property visit', async () => {
  const {controller:c,renderer,runtime,room,tab,press,text,write} = await propertyFixture();
  const field = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Study'});
  const other = {...room, id:'room-b',name:'Library',count:6};
  const stream = jest.mocked(watch).mock.lastCall;
  try {
    await act(async () => { stream?.[2]({...runtime, eventSequence:2, sections:[room,other]}); });
    await tab('People');
    await act(async () => { field().props.onChangeText('7'); });
    await tab('Lights');
    await tab('People');
    expect(field().props.value).toBe('7');
    await press('Settings');
    await press('Done · Close settings');
    expect(field().props.value).toBe('7');
    await tab('Home');
    await press('Count edits · 1');
    expect(text()).not.toContain('Library');
    expect(field().props.value).toBe('7');
    await press('Show all');
    expect(text()).toContain('Library');
    await tab('Cameras');
    for (const count of [7,8]) await act(async () => {
      stream?.[2]({...runtime,eventSequence:count, sections:[{...room,count},other]});
    });
    await tab('People');
    expect(field().props.value).toBe('8');
    await press('Add one to Study');
    await tab('Home');
    expect(text()).toContain('Count edits · 1');
    await act(async () => {
      await c.select(null);
      await c.select({id:'a',name:'Main house',role:'owner',lifecycle:'shadow',edgeOnline:true});
    });
    await tab('People');
    expect(field().props.value).toBe('2');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('edited-only count entry can pass through the reported value without dropping focus', async () => {
  const {renderer,tab,press,text,write,runtime,room} = await propertyFixture();
  const field = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Study'});
  try {
    await tab('People');
    await act(async () => { field().props.onChangeText('7'); });
    await tab('Home');
    await press('Count edits · 1');
    const original = field();
    await act(async () => { original.props.onFocus?.(); });
    await act(async () => { field().props.onChangeText('2'); });
    expect(field()).toBe(original);
    await act(async () => { field().props.onChangeText('25'); });
    expect(field().props.value).toBe('25');
    await act(async () => { field().props.onChangeText('2'); });
    await act(async () => { field().props.onBlur(); });
    expect(text()).toContain('No remaining count edits');
    await press('Show all');
    await press('Add one to Study');
    await press('Show edited only');
    await act(async () => { field().props.onFocus(); });
    await press('Reset Study to reported count');
    expect(text()).toContain('No remaining count edits');
    await press('Show all');
    await press('Add one to Study');
    await press('Show edited only');
    await act(async () => { field().props.onFocus(); });
    await act(async () => { field().props.onChangeText('2'); });
    const stream = jest.mocked(watch).mock.lastCall;
    await act(async () => { stream?.[2]({...runtime,eventSequence:2,sections:[{...room,coverage:'covered'}]}); });
    expect(text()).toContain('No remaining count edits');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a removed section or a change of access retires count edits and pins cannot return after sign-out', async () => {
  const {controller:c, runtime, room, tab, renderer, press, text, write} = await propertyFixture();
  const owner: Home = {id:'a', name:'Main house', role:'owner', lifecycle:'shadow', edgeOnline:true};
  const stream = jest.mocked(watch).mock.lastCall;
  const input = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Study'});
  jest.spyOn(c.api,'logout').mockResolvedValue(true);
  try {
    await tab('People');
    await press('Add one to Study');
    await press('Show edited only');
    await act(async () => { input().props.onFocus(); });
    await act(async () => { stream?.[2]({...runtime,eventSequence:2,sections:[]}); });
    await act(async () => { stream?.[2]({...runtime,eventSequence:3}); });
    expect(text()).toContain('No remaining count edits');
    await press('Show all');
    expect(input().props.value).toBe(String(room.count));
    await press('Add one to Study');
    await tab('Home');
    await press('Count edits · 1');
    await act(async () => { stream?.[2]({...runtime,eventSequence:4,home:{...owner,role:'viewer'}}); });
    expect(text()).toContain('Study');
    expect(text()).not.toMatch(/Show edited|Edited only|Reconcile Study/);
    await act(async () => { stream?.[2]({...runtime,eventSequence:5,home:owner}); });
    expect(input().props.value).toBe(String(room.count));
    await press('Add one to Study');
    await press('Pin to Home · Section · Study · room');
    await tab('Home');
    expect(text()).toContain('Count edits · 1');
    expect(text()).toContain('Pinned · 1 of 6');
    await act(async () => { await c.logout(); await c.login('other','password'); await c.select(owner); });
    expect(text()).not.toMatch(/Count edits|Pinned ·/);
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a live count change before a delayed receipt cannot leave a stale queued edit when refresh fails', async () => {
  const {controller:c, runtime, room, tab, renderer, press, text, write} = await propertyFixture();
  const receipt = deferred<Record<string,unknown>>();
  const dialog = jest.spyOn(Alert,'alert').mockImplementation((_title,_detail,buttons) => buttons?.[1]?.onPress?.());
  write.mockReturnValueOnce(receipt.promise);
  jest.mocked(c.api.runtime).mockRejectedValueOnce(new Error('offline'));
  try {
    await tab('People');
    await press('Add one to Study');
    await press('Reconcile Study');
    expect(write).toHaveBeenCalledTimes(1);
    await tab('Lights');
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:2,sections:[{...room,count:4}]});
      receipt.resolve({});
    });
    await tab('People');
    expect(text()).toContain('Queued correction for Study to 3');
    expect(text()).toContain('Refresh property state');
    expect(renderer.root.findByProps({accessibilityLabel:'Correct count for Study'}).props.value).toBe('4');
    expect(text()).not.toContain('Show edited only');
    expect(write).toHaveBeenCalledTimes(1);
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('override shortcut isolates explicit and external overrides and follows live changes', async () => {
  const {renderer, runtime, light, press, tab, text, write} = await propertyFixture();
  const lights = (['auto','forced_on','forced_off','external_override','auto'] as const).map((mode,index) => ({
    ...light, id:'f'+index, entity:'light.'+index, name:'Fixture '+index, mode, connected:index !== 4,
    zones: [{id:'z'+index,name:'Zone '+index}],
  }));
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:2,lights}); });
    await press('Light overrides · 3');
    expect(text()).toContain('3 of 5');
    expect(text()).toContain('Fixture 1');
    expect(text()).toContain('Fixture 2');
    expect(text()).toContain('Fixture 3');
    expect(text()).not.toContain('Fixture 0');
    expect(text()).not.toContain('Fixture 4');
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'Search lights'}).props.onChangeText('ZONE 2'); });
    expect(text()).toContain('Fixture 2');
    expect(text()).not.toContain('Fixture 1');
    await press('Clear search');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:3,lights:[light]}); });
    expect(text()).toContain('No light overrides.');
    await press('Show all');
    expect(text()).toContain('Desk lamp');
    await tab('Home');
    expect(text()).not.toContain('Light overrides');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test.each(['owner','manager'] as const)('People explains unavailable corrections and keeps eligible controls (%s)', async role => {
  const {renderer, runtime, room, tab, text, write} = await propertyFixture();
  const home:Home = {id:'a',name:'Main house',role,lifecycle:'shadow',edgeOnline:true};
  try {
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime,home,eventSequence:2,sections:[
        {...room,id:'a',name:'Hall',coverage:'covered',inferred:true},
        {...room,id:'b',name:'Kitchen',coverage:'partial',inferred:false},
        {...room,id:'c',name:'Pantry',coverage:'blind',inferred:false},
        {...room,coverage:'blind',inferred:true,uncertain:true},
      ]});
    });
    await tab('People');
    expect(text()).toMatch(/Coverage\s+covered/);
    expect(text()).toMatch(/Coverage\s+partial/);
    expect(text().match(/Only blind sections support count corrections/g)).toHaveLength(2);
    expect(text()).toContain('Count corrections require portal inference in this section.');
    expect(renderer.root.findAllByType(TextInput).map(input => input.props.accessibilityLabel))
      .toEqual(['Correct count for Study']);
    expect(text()).not.toMatch(/Reconcile (Hall|Kitchen|Pantry)/);
    expect(text()).toContain('Reconcile Study');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('correction review tracks policy changes, keeps the draft through stale reads and uses the latest label', async () => {
  const {controller:c, renderer, runtime, room, tab, text, write, press} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const approve = () => act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
  const report = (eventSequence:number, section:Runtime['sections'][number]) => act(async () => {
    jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence,sections:[section]});
  });
  const eligible = {...room,coverage:'blind' as const,inferred:true};
  try {
    await tab('People');
    await report(2,{...room,inferred:true}); // Coverage alone changes while the count is under review.
    await press('Add one to Study');
    await press('Reconcile Study');
    await report(3,eligible);
    await approve();
    expect(write).not.toHaveBeenCalled();
    expect(text()).toContain('confirm again');
    await press('Reconcile Study');
    await report(4,{...eligible,inferred:false});
    await approve();
    expect(write).not.toHaveBeenCalled();
    expect(text()).toContain('require portal inference');
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
    await act(async () => { jest.mocked(watch).mock.lastCall?.[3]('Live updates paused'); });
    jest.mocked(c.api.runtime).mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await c.refresh(); });
    await report(5,{...eligible,name:'Library'});
    const field = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Library'});
    expect(field().props.value).toBe('3');
    expect(renderer.root.findByProps({accessibilityLabel:'Reconcile Library'}).props.disabled).toBe(true);
    await act(async () => { jest.mocked(watch).mock.lastCall?.[3]('Live'); });
    await act(async () => { field().props.onChangeText(' 004 '); });
    await press('Reconcile Library');
    expect(dialog.mock.lastCall?.[0]).toBe('Correct Library to 4?');
    await approve();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('a','occupancy','room',{count:4,expected_count:2,expected_world_revision:2});
    expect(text()).toContain('Queued correction for Library to 4');
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('count adjustments can be reset to the latest report without issuing a correction', async () => {
  const {renderer, runtime, room, press, tab, text, write} = await propertyFixture();
  try {
    await tab('People');
    const field = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Study'});
    const disabled = (accessibilityLabel:string) =>
      renderer.root.findByProps({accessibilityLabel,accessibilityRole:'button'}).props.disabled;
    await press('Add one to Study');
    expect(field().props.value).toBe('3');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:2,sections:[{...room,count:0}]}); });
    expect(field().props.value).toBe('3');
    await press('Reset Study to reported count');
    expect(field().props.value).toBe('0');
    expect(disabled('Subtract one from Study')).toBe(true);
    await act(async () => { field().props.onChangeText('10000'); });
    expect(disabled('Add one to Study')).toBe(true);
    await press('Subtract one from Study');
    expect(field().props.value).toBe('9999');
    await act(async () => { field().props.onChangeText('wrong'); });
    expect(disabled('Add one to Study')).toBe(true);
    expect(disabled('Subtract one from Study')).toBe(true);
    expect(text()).toContain('10,000');
    await press('Reset Study to reported count');
    expect(field().props.value).toBe('0');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('readiness stays read-only, opens the affected light and retires stale results', async () => {
  const {controller:c, renderer, press, runtime, light, text, tab, write} = await propertyFixture();
  const ready = {homeId:'a', worldRevision:2, configRevision:7, issues:[]};
  const check = jest.spyOn(c.api,'readiness').mockResolvedValueOnce({...ready,issues:[
    {step:'Check the fixture assignment.',affected:[{kind:'light',id:light.id},{kind:'camera',id:'missing'}]},
    {step:'Verify the controller.',affected:[]},
  ]}).mockResolvedValue(ready);
  const changed = {...runtime,eventSequence:3,lights:[{...light,id:'other',name:'Porch',entity:'light.porch',connected:false},light]};
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](changed); });
    expect(check).not.toHaveBeenCalled();
    await press('Check readiness');
    expect(check).toHaveBeenCalledWith('a');
    expect(text()).toContain('Check the fixture assignment.');
    expect(text()).toContain('Verify the controller.');
    expect(text()).not.toContain('missing');
    await press('Light · Desk lamp · light.desk');
    expect(text().indexOf('light.desk')).toBeLessThan(text().indexOf('light.porch'));
    await tab('Home');
    await press('Check readiness');
    expect(text()).toContain('No blockers reported');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...changed,eventSequence:4,configRevision:8}); });
    expect(text()).not.toContain('No blockers reported');
    await press('Check readiness');
    expect(text()).toContain('Refresh this property');
    expect(text()).not.toContain('No blockers reported');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a failed readiness check clears the previous result and can be retried or hidden', async () => {
  const {controller:c, renderer, press, text, write} = await propertyFixture();
  const ready = {homeId:'a',worldRevision:2,configRevision:7,issues:[]};
  const check = jest.spyOn(c.api,'readiness').mockResolvedValueOnce(ready)
    .mockRejectedValueOnce(new Error('network details stay private')).mockResolvedValueOnce(ready);
  try {
    await press('Check readiness');
    expect(text()).toContain('No blockers reported');
    await press('Check readiness');
    expect(text()).not.toContain('No blockers reported');
    expect(text()).toContain('Could not verify activation readiness');
    expect(text()).not.toContain('network details');
    await press('Check readiness');
    expect(text()).toContain('No blockers reported');
    await press('Hide checks');
    expect(text()).not.toContain('No blockers reported');
    expect(check).toHaveBeenCalledTimes(3);
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Managers can check readiness and a permission change hides the report without losing Viewer access', async () => {
  const {controller:c, renderer, press, runtime, text, write} = await propertyFixture();
  const manager: Home = {id:'a',name:'Main house',role:'manager',lifecycle:'shadow',edgeOnline:true};
  const check = jest.spyOn(c.api,'readiness').mockResolvedValueOnce({
    homeId:'a',worldRevision:2,configRevision:7,issues:[],
  }).mockRejectedValueOnce(ApiError.response(403,'{"error":{"code":"forbidden"}}'));
  try {
    await act(async () => { await c.select(manager); });
    expect(text()).not.toContain('Enable automation');
    await press('Check readiness');
    expect(text()).toContain('No blockers reported');
    jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,home:{...manager,role:'viewer'}});
    await press('Check readiness');
    expect(text()).not.toContain('Check readiness');
    expect(text()).not.toContain('No blockers reported');
    expect(c.getSnapshot().home?.role).toBe('viewer');
    expect(check).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Map withholds pairing and capture after a readiness denial until a refresh verifies access', async () => {
  const {controller:c, renderer, press, runtime, text, tab} = await propertyFixture();
  const manager:Home = {id:'a', name:'Main house', role:'manager', lifecycle:'shadow', edgeOnline:true};
  jest.spyOn(c.api,'readiness').mockRejectedValueOnce(ApiError.response(403, '{"error":{"code":"forbidden"}}'));
  jest.mocked(c.api.runtime).mockRejectedValueOnce(new Error('Timeout')).mockResolvedValueOnce({...runtime,home:manager});
  try {
    await press('Check readiness');
    expect(text()).toContain('Refresh this property to check your access');
    await tab('Map');
    expect(text()).not.toMatch(/Pair local edge|Start mapping pass|Retry upload|Forget local pairing/);
    await press('Refresh property state');
    expect(text()).toContain('Start mapping pass');
    expect(text()).toContain('Pair local edge');
    expect(text()).not.toContain('Refresh property state');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test.each(['switch','background','revision'] as const)('a late readiness response cannot cross a %s boundary', async boundary => {
  const {controller:c, renderer, press, runtime, text, write} = await propertyFixture();
  const ready = {homeId:'a',worldRevision:2,configRevision:7,issues:[]};
  const pending = deferred<typeof ready>();
  jest.spyOn(c.api,'readiness').mockReturnValueOnce(pending.promise);
  try {
    await press('Check readiness');
    await act(async () => {
      if (boundary === 'switch') {
        jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,homeId:'other'});
        await c.select({id:'other',name:'Cabin',role:'owner',lifecycle:'shadow',edgeOnline:true});
      } else if (boundary === 'background') await c.setForeground(false);
      else jest.mocked(watch).mock.lastCall?.[2]({...runtime,worldRevision:3,eventSequence:2});
      pending.resolve(ready);
    });
    expect(text()).not.toContain('No blockers reported');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('sign out can be cancelled and never signs out a different selection', async () => {
  const {controller, press, renderer} = await propertyFixture();
  const logout = jest.spyOn(controller, 'logout').mockResolvedValue();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    await press('Property controls');
    await press('Sign out');
    expect(logout).not.toHaveBeenCalled();
    expect(dialog.mock.lastCall?.[0]).toMatch(/Sign out/);
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    await press('Sign out');
    await act(async () => {
      await controller.select(null);
      dialog.mock.lastCall?.[2]?.[1]?.onPress?.();
    });
    expect(logout).not.toHaveBeenCalled();
    await press('Sign out');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(logout).toHaveBeenCalledTimes(1);
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('light observations use device local time and keep missing feedback explicit', async () => {
  const {renderer, runtime, light, text, tab} = await propertyFixture();
  const observedAt = Date.parse('2026-08-06T22:20:42Z');
  try {
    await tab('Lights');
    expect(text()).toMatch(/Last observed:\s+Not observed/);
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, lights: [{...light, observedAt}]});
    });
    expect(text()).toContain(new Date(observedAt).toLocaleString());
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('temporary control and a future wall-switch setting are independent confirmed choices', async () => {
  const {press, renderer, write, runtime, light, text, tab} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const accept = async () => act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
  try {
    await tab('Lights');
    await press('Force duration · Until I resume Auto for Desk lamp · light.desk');
    expect(text()).not.toContain('Until rooms are empty');
    await press('Set force duration to 15 minutes for Desk lamp · light.desk');
    await press('Force Off for Desk lamp · light.desk');
    expect(dialog.mock.lastCall?.[1]).toMatch(/15 minutes/);
    expect(write).not.toHaveBeenCalled();
    await accept();
    expect(write).toHaveBeenCalledWith('a', 'mode', 'lamp', {
      mode:'forced_off', return_to_auto:'15m', expected_config_revision:7, expected_override_mode:'auto',
    });
    const held = {...light, mode:'forced_off' as const, overrideId:'first', overrideUntil:Date.now()+90_000,
      zones:[{id:'desk',name:'Desk'}]};
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:2,lights:[held]}); });
    expect(text()).toContain(new Date(held.overrideUntil).toLocaleString());
    await press('Wall switch · Until I resume Auto for Desk lamp · light.desk');
    await press('Set wall switch to Until rooms are empty for Desk lamp · light.desk');
    expect(dialog.mock.lastCall?.[1]).toMatch(/future/i);
    await accept();
    expect(write).toHaveBeenLastCalledWith('a', 'wallSwitch', 'lamp', {
      return_to_auto:'when_empty', expected_config_revision:7,
    });
    await press('Resume Auto for Desk lamp · light.desk');
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:3,lights:[{...held,overrideId:'next'}]});
    });
    await accept();
    expect(write).toHaveBeenCalledTimes(2);
    expect(text()).toContain('confirm again');
    await press('Resume Auto for Desk lamp · light.desk');
    await accept();
    expect(write).toHaveBeenLastCalledWith('a', 'mode', 'lamp', {
      mode:'auto', expected_config_revision:7, expected_override_mode:'forced_off', expected_override_id:'next',
    });
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('retiring an unused selection identifies the device and rejects a changed live review', async () => {
  const {press, renderer, write, runtime, light, text, tab, controller} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const show = (entity: string, eventSequence: number) => act(async () => {
    const live = jest.mocked(watch).mock.lastCall;
    live?.[3]('Live');
    live?.[2]({...runtime, eventSequence, edge: {...runtime.edge, id: 'edge'}, lifecycleStatus: 'applied',
      applied: 'shadow', appliedRevision: 7, lights: [{...light, managed: false, entity}]});
  });
  try {
    await show('light.desk', 2);
    await tab('Lights');
    await press('Retire Desk lamp · light.desk');
    expect(dialog.mock.lastCall?.[0]).toContain('Desk lamp');
    expect(dialog.mock.lastCall?.[1]).toMatch(/light.desk.*Home Assistant/s);
    await show('light.other', 3);
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(text()).toContain('confirm again');
    expect(write).not.toHaveBeenCalled();
    jest.mocked(controller.api.runtime).mockResolvedValueOnce({...runtime, eventSequence: 4, configRevision: 8, lights: []});
    await press('Retire Desk lamp · light.other');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledWith('a','retire','lamp',{
      expected_config_revision: 7, expected_world_revision: 2, expected_entity_id: 'light.other', expected_edge_id: 'edge',
    });
    expect(text()).toContain('Selection retired');
    expect(text()).not.toContain('light.other');
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('People shows an earlier rejection after reopening without changing the reading', async () => {
  const {renderer, runtime, text, tab} = await propertyFixture();
  try {
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, eventSequence: 2,
        corrections: [{correctionId: 'x'.repeat(43), sectionId: 'room', requestedCount: 7,
          worldRevision: runtime.worldRevision, status: 'rejected'}]});
    });
    await tab('People');
    expect(text()).toContain('Controller rejected the correction to 7');
    expect(text()).toMatch(/2\s+people/);
    expect(text()).not.toContain('Correction queued');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Resume all confirms the property and holds again after a live replacement', async () => {
  const {press, renderer, write, runtime, light, text, tab} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const show = (overrideId: string, eventSequence: number) => act(async () => {
    const live = jest.mocked(watch).mock.lastCall;
    live?.[3]('Live');
    live?.[2]({...runtime,eventSequence,edge:{...runtime.edge,id:'edge'},lights:[
      {...light,mode:'forced_on',overrideId},
      {...light,id:'wall',entity:'light.hall',name:'Hall',mode:'external_override'},
      {...light,id:'auto',entity:'light.auto',name:'Other'},
    ]});
  });
  try {
    await show('old',2);
    await tab('Lights');
    await press('Resume all · 2');
    expect(dialog.mock.lastCall?.[0]).toContain('Main house');
    expect(dialog.mock.lastCall?.[1]).toMatch(/Desk lamp.*Hall/s);
    expect(dialog.mock.lastCall?.[1]).not.toContain('Other');
    await show('new',3);
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(text()).toContain('confirm again');
    expect(write).not.toHaveBeenCalled();
    await press('Resume all · 2');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledWith('a','resumeAll','',{
      expected_config_revision:7, expected_edge_id:'edge', expected_overrides:[
        {id:'lamp',mode:'forced_on',override_id:'new'}, {id:'wall',mode:'external_override'},
      ],
    });
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('manual light control requires a matching fixture and a deliberate confirmation', async () => {
  const {press, renderer, write, runtime, light, text, tab} = await propertyFixture();
  await tab('Lights');
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    await press('Force On for Desk lamp · light.desk');
    expect(write).not.toHaveBeenCalled();
    expect(dialog.mock.lastCall?.slice(0, 2).join(' ')).toMatch(/Desk lamp/);
    expect(dialog.mock.lastCall?.slice(0, 2).join(' ')).toMatch(/Force On/);
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(write).not.toHaveBeenCalled();
    await press('Force On for Desk lamp · light.desk');
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, lights: [{...light, entity: 'light.replaced'}]});
      dialog.mock.lastCall?.[2]?.[1]?.onPress?.();
    });
    expect(write).not.toHaveBeenCalled();
    expect(text()).toContain('confirm again');
    await press('Force On for Desk lamp · light.replaced');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledWith('a', 'mode', 'lamp', {
      mode: 'forced_on', expected_config_revision: 7, expected_override_mode: 'auto',
    });
    expect(text()).toMatch(/accepted/);
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test.each(['accepted', 'edited', 'unconfirmed'])('live counts after a missed occupancy reading (%s)', async outcome => {
  const {tab, renderer, press, write, runtime, room} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    if (outcome === 'unconfirmed') write.mockRejectedValueOnce(new UnconfirmedChange());
    await tab('People');
    const field = () => renderer.root.findByProps({accessibilityLabel: 'Correct count for Study'});
    await act(async () => { field().props.onChangeText('8'); });
    await press('Reconcile Study');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(field().props.value).toBe('8');
    if (outcome === 'edited') await act(async () => { field().props.onChangeText('10'); });
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, eventSequence: 9, sections: [{...room, count: 9}]});
    });
    expect(field().props.value).toBe(outcome === 'accepted' ? '9' : outcome === 'edited' ? '10' : '8');
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('an open count confirmation expires when the reporting controller changes', async () => {
  const {tab, renderer, press, write, runtime, text} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const writer = (id:string) => jest.mocked(watch).mock.lastCall?.[2]({...runtime,edge:{...runtime.edge,id}});
  try {
    await tab('People');
    await act(async () => { writer('original'); });
    await act(async () => { renderer.root.findByType(TextInput).props.onChangeText('8'); });
    await press('Reconcile Study');
    await act(async () => {
      writer('replacement');
      dialog.mock.lastCall?.[2]?.[1]?.onPress?.();
    });
    expect(write).not.toHaveBeenCalled();
    expect(text()).toContain('confirm again');
    expect(renderer.root.findByType(TextInput).props.value).toBe('8');
    await press('Reconcile Study');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledWith('a','occupancy','room',{
      count:8, expected_count:2, expected_world_revision:2, expected_edge_id:'replacement',
    });
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('reviewed occupancy is bounded, preserves the draft and rechecks the selected count', async () => {
  const {tab, renderer, press, write, runtime, room, text} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    await tab('People');
    const change = async (value: string) => act(async () => {
      renderer.root.findByType(TextInput).props.onChangeText(value);
    });
    const button = () => renderer.root.findByProps({accessibilityRole: 'button', accessibilityLabel: 'Reconcile Study'});
    for (const invalid of ['', '1.1', '10001', '-1', '+7', '1e1', '7 8']) {
      await change(invalid);
      expect(button().props.disabled).toBe(true);
    }
    expect(text()).toContain('10,000');
    await change('7');
    await press('Reconcile Study');
    expect(dialog.mock.lastCall?.slice(0, 2).join(' ')).toMatch(/Study.*7/);
    expect(write).not.toHaveBeenCalled();
    await change('8');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).not.toHaveBeenCalled();
    await press('Reconcile Study');
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, sections: [{...room, count: 4}]});
      dialog.mock.lastCall?.[2]?.[1]?.onPress?.();
    });
    expect(write).not.toHaveBeenCalled();
    expect(renderer.root.findByType(TextInput).props.value).toBe('8');
    await press('Reconcile Study');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledWith('a', 'occupancy', 'room', {
      count: 8, expected_count: 4, expected_world_revision: 2,
    });
    expect(text()).toContain('Queued correction for Study');
    for (const count of [8, 9]) {
      await act(async () => {
        jest.mocked(watch).mock.lastCall?.[2]({...runtime, eventSequence: count, sections: [{...room, count}]});
      });
      expect(renderer.root.findByType(TextInput).props.value).toBe(String(count));
    }
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test.each(['activation', 'correction'])('a live world update before redraw cannot change the reviewed %s', async action => {
  const {tab, renderer, press, write, runtime, text} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    if (action === 'correction') {
      await tab('People');
      await press('Add one to Study');
    } else if (text().includes('Property controls')) await press('Property controls');
    const label = action === 'correction' ? 'Reconcile Study' : 'Enable automation';
    const open = renderer.root.findByProps({accessibilityRole:'button', accessibilityLabel:label}).props.onPress;
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, eventSequence:2, worldRevision:3});
      open();
    });
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).not.toHaveBeenCalled();
    expect(text()).toContain('confirm again');
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('a count conflict refreshes the report, preserves the correction and requires another approval', async () => {
  const {tab, renderer, press, write, runtime, room, controller:c, text} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const approve = () => act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
  try {
    await tab('People');
    const input = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Study'});
    await act(async () => { input().props.onChangeText('7'); });
    await press('Reconcile Study');
    write.mockRejectedValueOnce(ApiError.response(409, '{"error":{"code":"revision_conflict"}}'));
    jest.mocked(c.api.runtime).mockResolvedValue({...runtime,worldRevision:3,eventSequence:4,sections:[{...room,count:0}]});
    await approve();
    expect(write).toHaveBeenCalledTimes(1);
    expect(text()).toMatch(/confirm again/i);
    expect(text()).not.toContain('Queued correction');
    expect(input().props.value).toBe('7');
    await press('Reconcile Study');
    expect(dialog.mock.lastCall?.[1]).toContain('last reported count is 0');
    expect(write).toHaveBeenCalledTimes(1);
    await approve();
    expect(write).toHaveBeenLastCalledWith('a', 'occupancy', 'room', {
      count:7, expected_count:0, expected_world_revision:3,
    });
    expect(text()).toContain('Queued correction for Study');
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('compact controls show a paused stream beside the cached edge state with muted alerts', async () => {
  const dimensions = jest.spyOn(Dimensions, 'get').mockReturnValue({width: 320, height: 640, fontScale: 1, scale: 1});
  const {renderer, press, text} = await propertyFixture();
  try {
    await press('Settings');
    await act(async () => {
      renderer.root.findAllByType(Switch).find(toggle => toggle.props.accessibilityLabel === 'Controller connection')?.props.onValueChange(false);
    });
    await press('Done · Close settings');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[3]('Live updates paused'); });
    expect(text()).toContain('Property controls');
    expect(text()).toContain('Edge online');
    expect(text()).toContain('Live updates paused');
  } finally {
    dimensions.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('forgetting a local pairing explains saved passes and requires confirmation', async () => {
  const {renderer, controller, tab, press} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const forget = jest.spyOn(controller, 'forgetPairing').mockResolvedValue();
  jest.spyOn(controller.mapping, 'available', 'get').mockReturnValue(true);
  jest.spyOn(controller.mapping, 'checkCapabilities').mockResolvedValue();
  const fingerprint = 'abcd1234'.repeat(8);
  jest.spyOn(controller, 'phoneFingerprint').mockResolvedValue(fingerprint);
  try {
    await tab('Map');
    const pairing = renderer.root.findAllByType(Text).map(node => node.props.children).flat().join(' ');
    expect(pairing).toContain(fingerprint);
    expect(pairing).toContain('Paired phones');
    expect(pairing).toMatch(/every active session/);
    await press('Forget local pairing');
    expect(dialog.mock.lastCall?.[0]).toContain('Main house');
    expect(dialog.mock.lastCall?.[1]).toMatch(/saved passes.*revoke/);
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(forget).not.toHaveBeenCalled();
    await press('Forget local pairing');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(forget).toHaveBeenCalledTimes(1);
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('a masked recovery code can be typed, retried and cleared when the challenge expires', async () => {
  const {renderer, controller, press, text} = await settingsFixture();
  const input = (label: string) => renderer.root.findAllByType(TextInput).find(field => field.props.accessibilityLabel === label);
  jest.spyOn(controller.api, 'login').mockResolvedValue('challenge');
  const verify = jest.spyOn(controller.api, 'totp')
    .mockRejectedValueOnce(ApiError.response(401, '{"error":{"code":"invalid_credentials"}}'))
    .mockRejectedValueOnce(ApiError.response(401, '{"error":{"code":"invalid_totp_challenge"}}'));
  try {
    await act(async () => {
      input('Email')?.props.onChangeText('person@example.test');
      input('Password')?.props.onChangeText('password');
    });
    await press('Sign in');
    const code = () => input('Authenticator or recovery code');
    expect(code()?.props).toMatchObject({secureTextEntry: true, keyboardType: 'default'});
    await act(async () => { code()?.props.onChangeText('ABCD-EFAB'); });
    await press('Verify');
    expect(verify).toHaveBeenCalledWith('challenge', 'ABCD-EFAB');
    expect(code()?.props.value).toBe('');
    expect(text()).toMatch(/Check your authenticator or recovery code/);
    await act(async () => { code()?.props.onChangeText('000000'); });
    await press('Verify');
    expect(text()).toMatch(/expired/);
    expect(input('Email')?.props.value).toBe('person@example.test');
    expect(input('Password')?.props.value).toBe('');
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test('changing channels and alerts in Settings leaves the launch question available', async () => {
  const {renderer, press, text} = await settingsFixture();
  try {
    await press('Settings');
    await press('Nightly');
    await act(async () => {
      renderer.root.findAllByType(Switch).find(toggle => toggle.props.accessibilityLabel === 'New versions')?.props.onValueChange(false);
    });
    await press('Done · Close settings');
    expect(text()).toContain('Check for updates automatically?');
    await press('No thanks');
    expect(text()).not.toContain('Check for updates automatically?');
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test('bundled notes work offline and a blocked source release offers no download', async () => {
  const {renderer, press, text} = await settingsFixture();
  const request = jest.spyOn(platform, 'invoke').mockResolvedValue({status: 200, body: encode(utf8(JSON.stringify({
    draft: false, prerelease: false, target_commitish: 'a'.repeat(40), tag_name: 'v1.0.0',
    body: '## Changes\nNew release notes.',
    assets: [{name: 'LumenSight-Mobile-1.0.0-source.tar.gz', state: 'uploaded', size: 100, digest: 'sha256:' + 'e'.repeat(64)}],
  })))});
  try {
    await press('Settings');
    await press('What’s new in v' + mobileVersion);
    expect(text()).toContain(runningNotes);
    expect(request).not.toHaveBeenCalled();
    await press('Check for updates');
    expect(text()).toContain('New release notes.');
    expect(text()).toContain(incompatibleBuild);
    expect(text()).not.toMatch(/Download phone source|Open TestFlight|Open App Store|Open Google Play/);
  } finally {
    request.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('the signed-out launch prompt keeps checks off when declined', async () => {
  jest.useFakeTimers();
  const request = jest.spyOn(platform, 'invoke');
  const {renderer, saved, press, text} = await settingsFixture();
  try {
    expect(text()).toContain('Check for updates automatically?');
    expect(text()).toContain('GitHub');
    await press('No thanks');
    expect(saved.get('lumen_preferences_v1')).toBe(exportPreferences(defaults));
    expect(text()).not.toContain('Check for updates automatically?');
    await act(async () => { await jest.advanceTimersByTimeAsync(checkInterval); });
    expect(request).not.toHaveBeenCalled();
    expect(text()).toContain('Sign in');
  } finally {
    await act(async () => { renderer.unmount(); });
    request.mockRestore();
    jest.useRealTimers();
  }
});

test('the phone announces launch and later releases outside Settings and opens the matching update', async () => {
  jest.useFakeTimers();
  let version = '1.0.0';
  const request = jest.spyOn(platform, 'invoke').mockImplementation(async operation => {
    expect(operation).toBe('http.request');
    return {status: 200, body: encode(utf8(JSON.stringify({
      draft: false, prerelease: false, target_commitish: 'a'.repeat(40), tag_name: 'v' + version,
      body: formatMarker + '\n## Changes\nPhone improvements.',
      assets: [{name: 'LumenSight-Mobile-' + version + '-source.tar.gz', state: 'uploaded',
        size: 100, digest: 'sha256:' + 'e'.repeat(64)}],
    })))};
  });
  const {renderer, saved, press, text} = await settingsFixture();
  try {
    await act(async () => { await jest.advanceTimersByTimeAsync(3000); });
    expect(request).not.toHaveBeenCalled();
    await press('Enable checks');
    expect(saved.get('lumen_preferences_v1')).toBe(exportPreferences({...defaults, automaticChecks: true}));
    await act(async () => { await jest.advanceTimersByTimeAsync(2500); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Sign in');
    expect(text()).toContain('Stable v1.0.0');
    await press('Dismiss');
    await act(async () => { await jest.advanceTimersByTimeAsync(checkInterval); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain('Stable v1.0.0');
    version = '1.0.1';
    await act(async () => { await jest.advanceTimersByTimeAsync(checkInterval); });
    expect(text()).toContain('Stable v1.0.1');
    expect(text()).toContain('Sign in');
    await press('View update');
    expect(text()).toContain('Phone improvements.');
    expect(text()).toContain('Download phone source');
    expect(text()).toContain('1.0.1');
    expect(request).toHaveBeenCalledTimes(3);
    expect(text()).not.toContain('COORDINATOR');
    await press('Done · Close update');
    expect(text()).toContain('Sign in');
    expect(text()).not.toContain('Stable v1.0.1');
  } finally {
    await act(async () => { renderer.unmount(); });
    request.mockRestore();
    jest.useRealTimers();
  }
});

test('signed-out Settings shows the running build, restores portable choices with consent and opens help', async () => {
  const {renderer, saved, press, text} = await settingsFixture();
  const share = jest.spyOn(Share, 'share').mockResolvedValue({action: Share.sharedAction, activityType: undefined});
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.());
  try {
    await press('Settings');
    expect(text()).toContain(mobileVersion);
    expect(renderer.root.findAllByType(Switch)).toHaveLength(4);
    expect(renderer.root.findByProps({accessibilityLabel: 'Stable', accessibilityRole: 'button'})
      .props.accessibilityState.selected).toBe(true);
    await press('Nightly');
    expect(saved.get('lumen_preferences_v1')).toBe(exportPreferences({...defaults, channel: 'nightly'}));
    await press('Export preferences');
    expect(share).toHaveBeenLastCalledWith({message: exportPreferences({...defaults, channel: 'nightly'})});
    const imported = exportPreferences({...defaults, automaticChecks: true, updateNotifications: false});
    await press('Import preferences');
    const paste = () => renderer.root.findByProps({accessibilityLabel: 'Preferences JSON'});
    await act(async () => paste().props.onChangeText('private data'));
    await press('Review import');
    expect(text()).toMatch(/unedited JSON/);
    expect(dialog).not.toHaveBeenCalled();
    await act(async () => paste().props.onChangeText(imported));
    await press('Review import');
    expect(dialog.mock.calls[0]?.[1]).toMatch(/checks.*unchanged/i);
    expect(dialog.mock.calls[0]?.[1]).toContain('Nightly → Stable');
    expect(dialog.mock.calls[0]?.[1]).toContain('New versions · On → Off');
    expect(dialog.mock.calls[0]?.[1]).toContain('Controller connection · On');
    expect(dialog.mock.calls[0]?.[1]).toContain('Automation changes · On');
    const localImport = exportPreferences({...defaults, updateNotifications:false});
    expect(saved.get('lumen_preferences_v1')).toBe(localImport);
    expect(saved.get('lumen_update_question_pending')).toBe('1');
    dialog.mockImplementationOnce((_title, _message, buttons) => buttons?.[0]?.onPress?.());
    await press('Restore default preferences');
    expect(saved.get('lumen_preferences_v1')).toBe(localImport);
    await press('Restore default preferences');
    expect(saved.get('lumen_preferences_v1')).toBe(exportPreferences(defaults));
    expect(saved.get('lumen_original_coordinator')).toBe('https://example.test');
    await press('Open quick guide');
    expect(text()).toContain('Shadow mode never switches a light');
    await press('Share support template');
    const template = share.mock.calls.at(-1)?.[0].message;
    expect(template).toContain(mobileVersion);
    expect(template).toContain('What happened?');
    expect(template).not.toMatch(/example.test|https?:|@/);
    expect(open).not.toHaveBeenCalled();
    await press('Report a bug');
    await press('Suggest an improvement');
    await press('GitHub Releases');
    expect(open.mock.calls.map(([url]) => decodeURIComponent(url))).toEqual([
      expect.stringContaining('/issues/new?title=Bug'),
      expect.stringContaining('/issues/new?title=Suggestion'),
      expect.stringMatching(/Lumen-Sight\/releases$/),
    ]);
    expect(open.mock.calls.flat().join()).not.toContain('example.test');
    await press('Done · Close settings');
    expect(text()).toContain('Sign in');
  } finally {
    await act(async () => { renderer.unmount(); });
    jest.restoreAllMocks();
  }
});

test('account review shows the current session and blocks deletion for a paired sole Owner', async () => {
  const {controller: c, renderer, press, text} = await settingsFixture();
  const date = '2026-12-12T00:00:00.000Z';
  const account: AccountOverview = {
    id: 'user', email: 'owner@test.invalid', createdAt: date, review: 'receipt',
    sessions: [{id: 'ours', current: true, client: 'mobile', createdAt: date, expiresAt: date},
      {id: 'other', current: false, client: 'desktop', createdAt: date, expiresAt: date}],
    households: [{id: 'a', name: 'Home', role: 'owner', outcome: 'release',
      properties: [{id: 'first', name: 'Cabin', paired: true}]}],
  };
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  jest.spyOn(c.api, 'account').mockResolvedValueOnce(account)
    .mockResolvedValue({...account, sessions: account.sessions.filter(s => s.current)});
  const revoke = jest.spyOn(c.api, 'revokeSession').mockResolvedValue();
  const remove = jest.spyOn(c.api, 'deleteAccount');
  jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.())
    .mockImplementationOnce((_title, _message, buttons) => buttons?.[0]?.onPress?.());
  try {
    await act(async () => { await c.login('owner', 'test'); });
    await press('Settings');
    await press('Load account details');
    await press('Active sessions (2)');
    expect(text()).toContain('This phone');
    expect(text()).toContain('Paired phones');
    expect(text()).not.toContain('Sign out mobile session');
    await press('Sign out desktop session');
    expect(revoke).not.toHaveBeenCalled();
    await press('Sign out desktop session');
    expect(revoke).toHaveBeenCalledWith('other');
    expect(text()).not.toContain('Sign out desktop session');
    await press('Back to account');
    await press('Review account deletion');
    expect(text()).toContain('Release each paired controller');
    expect(text()).not.toContain('Delete account permanently');
    await press('Invite Owner to Home');
    expect(text()).toContain('New Owner email');
    expect(text()).not.toContain('Delete account permanently');
    await press('Back to account');
    expect(remove).not.toHaveBeenCalled();
  } finally {
    await act(async () => { renderer.unmount(); });
    jest.restoreAllMocks();
  }
});

test('a blocked transfer goes straight to the right household and duplicate sessions have distinct controls', async () => {
  const {controller:c, renderer, press, text} = await settingsFixture();
  const early = '2026-12-12T00:00:00.000Z', late = '2026-12-14T00:00:00.000Z';
  const account: AccountOverview = {
    id:'user',email:'owner@example.test',createdAt:early,review:'review',
    sessions:[
      {id:'this-phone',current:true,client:'mobile',createdAt:late,expiresAt:late},
      {id:'old-desktop',current:false,client:'desktop',createdAt:early,expiresAt:late},
      {id:'new-desktop',current:false,client:'desktop',createdAt:late,expiresAt:late},
    ],
    households:[
      {id:'home',name:'Flat',role:'owner',outcome:'remove',properties:[]},
      {id:'family',name:'Cottage',role:'owner',outcome:'transfer',properties:[]},
      {id:'work',name:'Studio',role:'viewer',outcome:'leave',properties:[]},
    ],
  };
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([]);
  jest.spyOn(c.api,'account').mockResolvedValue(account);
  const invite = jest.spyOn(c.api,'invite').mockImplementation(async (householdId,email,role) => ({
    householdId,email,role,invitationCode:'single-use-code',invitationId:'issued',expiresAt:new Date(Date.now()+60000).toISOString(),
  }));
  const revoke = jest.spyOn(c.api,'revokeSession').mockResolvedValue();
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  try {
    await act(async () => { await c.login('user','test'); });
    await press('Settings');
    await press('Load account details');
    await press('Active sessions (3)');
    expect(text()).toContain('Sign out desktop session · ' + new Date(early).toLocaleString());
    expect(text()).not.toContain('new-desktop');
    await press('Sign out desktop session · ' + new Date(late).toLocaleString());
    expect(dialog.mock.lastCall?.[1]).toContain(new Date(late).toLocaleString());
    expect(revoke).not.toHaveBeenCalled();
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(revoke).toHaveBeenCalledWith('new-desktop');
    await press('Back to account');
    await press('Review account deletion');
    expect(text()).not.toContain('Invite Owner to Flat');
    expect(text()).not.toContain('Invite Owner to Studio');
    await press('Invite Owner to Cottage');
    expect(invite).not.toHaveBeenCalled();
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'New Owner email'}).props.onChangeText('next@example.test'); });
    await press('Create Owner invitation');
    expect(dialog.mock.lastCall?.[1]).toContain('Cottage');
    expect(invite).not.toHaveBeenCalled();
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(invite).toHaveBeenCalledWith('family','next@example.test','owner',expect.anything());
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('household lookup identifies a similarly named property before an Owner handoff and never narrows deletion review', async () => {
  const {controller:c, renderer, press, text} = await settingsFixture();
  const date = '2026-12-12T00:00:00.000Z';
  const account: AccountOverview = {
    id:'user', email:'owner@example.test', createdAt:date, review:'not-for-display',
    sessions:[{id:'this-phone', current:true, client:'mobile', createdAt:date, expiresAt:date}],
    households:[
      {id:'north', name:'Family', role:'owner', outcome:'release',
        properties:[{id:'camden',name:'Cabin',paired:true}]},
      {id:'south', name:'Family', role:'owner', outcome:'remove',
        properties:[{id:'portland',name:'Cabin',paired:false},{id:'unit',name:'Annex',paired:false}]},
      {id:'work', name:'Studio', role:'manager', outcome:'leave', properties:[]},
    ],
  };
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([]);
  jest.spyOn(c.api,'account').mockResolvedValue(account);
  const invite = jest.spyOn(c.api,'invite').mockImplementation(async (householdId,email,role) => ({
    householdId,email,role,invitationCode:'single-use-code',invitationId:'issued',expiresAt:new Date(Date.now()+60000).toISOString(),
  }));
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  const search = async (term:string) => act(async () => {
    renderer.root.findByProps({accessibilityLabel:'Search households'}).props.onChangeText(term);
  });
  try {
    await act(async () => { await c.login('user','test'); });
    await press('Settings');
    await press('Load account details');
    await press('Show properties for Family · north');
    expect(text()).toContain('Cabin · camden · controller paired');
    await search('MANAGER');
    expect(text()).toContain('Studio');
    expect(text()).not.toContain('Invite Owner');
    await search('absent');
    expect(text()).toContain('No matching households');
    await press('Clear search');
    await search('  PORTLAND  OWNER cabin ');
    expect(text()).toContain('1 of 3 households');
    expect(text()).toContain('Cabin · portland · no controller paired');
    expect(text()).not.toMatch(/camden|north|not-for-display/);
    await press('Review account deletion');
    expect(text()).toContain('Release each paired controller');
    expect(text()).toContain('Family · north');
    expect(text()).toContain('Family · south');
    expect(text()).not.toContain('Delete account permanently');
    await press('Back to account');
    await search('Cabin PORTLAND');
    await press('Invite Owner to Family · south');
    expect(text()).toContain('Annex');
    expect(text()).not.toContain('camden');
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'New Owner email'}).props.onChangeText('next@example.test'); });
    await press('Create Owner invitation');
    expect(dialog.mock.lastCall?.[1]).toContain('Family · south');
    expect(dialog.mock.lastCall?.[1]).toContain('2 properties');
    expect(invite).not.toHaveBeenCalled();
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(invite).toHaveBeenCalledWith('south','next@example.test','owner',expect.anything());
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test.each(['recipient', 'household', 'panel'])('changing the %s cancels an open Owner invitation review', async change => {
  const {controller:c, renderer, press} = await settingsFixture();
  const date = '2026-12-12T00:00:00.000Z';
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([]);
  jest.spyOn(c.api,'account').mockResolvedValue({
    id:'user', email:'owner@example.test', createdAt:date, review:'not-for-display',
    sessions:[{id:'this-phone', current:true, client:'mobile', createdAt:date, expiresAt:date}],
    households:['north','south'].map(id => ({id,name:'Family',role:'owner',outcome:'remove',properties:[]})),
  });
  const invite = jest.spyOn(c.api,'invite').mockImplementation(async (householdId,email,role) => ({
    householdId,email,role,invitationCode:'single-use-code',invitationId:'issued',expiresAt:new Date(Date.now()+60000).toISOString(),
  }));
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  const type = (email:string) => act(async () => {
    renderer.root.findByProps({accessibilityLabel:'New Owner email'}).props.onChangeText(email);
  });
  try {
    await act(async () => { await c.login('user','test'); });
    await press('Settings');
    await press('Load account details');
    await press('Invite Owner to Family · north');
    await type('first@example.test');
    await press('Create Owner invitation');
    if (change === 'recipient') await type('second@example.test');
    else if (change === 'household') {
      await press('Back to account');
      await press('Invite Owner to Family · south');
    } else await press('Done · Close settings');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(invite).not.toHaveBeenCalled();
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test.each(['invitation', 'session'] as const)('confirmed %s is acknowledged if the account reload fails', async action => {
  const {controller: c, renderer, press, text} = await settingsFixture();
  const date = '2026-12-12T00:00:00.000Z';
  const account: AccountOverview = {
    id: 'user', email: 'owner@test.invalid', createdAt: date, review: 'receipt', households: [],
    sessions: [{id: 'ours', current: true, client: 'mobile', createdAt: date, expiresAt: date},
      {id: 'other', current: false, client: 'desktop', createdAt: date, expiresAt: date}],
  };
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  jest.spyOn(c.api, 'account').mockResolvedValueOnce(account).mockRejectedValue(new Error('private network detail'));
  jest.spyOn(c.api, 'revokeSession').mockResolvedValue();
  jest.spyOn(c.api, 'acceptInvitation').mockResolvedValue({householdId:'a',role:'manager'});
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.());
  try {
    await act(async () => { await c.login('owner', 'test'); });
    await press('Settings');
    await press('Load account details');
    if (action === 'invitation') {
      await press('Accept invitation');
      await act(async () => {
        renderer.root.findByProps({accessibilityLabel: 'One-time invitation', secureTextEntry: true}).props.onChangeText('example');
      });
      await press('Join household');
      expect(text()).toContain('Invitation accepted');
      expect(text()).toContain('Manager');
      expect(text()).not.toContain('Join household');
    } else {
      await press('Active sessions (2)');
      await press('Sign out desktop session');
      expect(dialog.mock.lastCall?.[1]).toMatch(/local/i);
      expect(text()).toContain('Coordinator session ended');
      expect(text()).not.toContain('Sign out desktop session');
    }
    expect(text()).toContain('Load account details');
    expect(text()).not.toContain('private network detail');
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('small screens keep visible tab and Done names and speak the entire property name', async () => {
  const dims = jest.spyOn(Dimensions, 'get').mockReturnValue({width:320,height:640,fontScale:1.5,scale:1});
  const {renderer,controller,press} = await propertyFixture();
  try {
    const name = 'A long property and building designation '.repeat(5).trim();
    await act(async () => {
      await controller.select({id:'a', name, role:'owner', lifecycle:'shadow', edgeOnline:true});
    });
    const title = renderer.root.findByProps({accessibilityLabel: name + ' · owner'});
    expect(title.props.numberOfLines).toBe(2);
    for (const visible of ['Home','Lights','Cameras','People','Map']) {
      const tab = renderer.root.findByProps({accessibilityRole:'tab', accessibilityLabel:visible});
      expect(tab.findByType(Text).props.children).toBe(visible);
    }
    await press('Settings');
    const done = renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel:'Done · Close settings'});
    expect(done.findByType(Text).props.children).toBe('Done');
    await press('Done · Close settings');
  } finally {
    await act(async () => {renderer.unmount();});
    dims.mockRestore();
  }
});

test('account controls bind invitation delivery and export to the active settings view', async () => {
  const {controller: c, renderer, press, text} = await settingsFixture();
  const date = '2026-12-12T00:00:00.000Z';
  const account: AccountOverview = {
    id: 'user', email: 'owner@test.invalid', createdAt: date, review: 'receipt',
    sessions: [{id: 'ours', current: true, client: 'mobile', createdAt: date, expiresAt: date}],
    households: [{id: 'family', name: 'House', role: 'owner', outcome: 'leave', properties: []}],
  };
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  jest.spyOn(c.api, 'account').mockResolvedValue(account);
  const delivered = jest.fn().mockResolvedValue(undefined);
  const send = jest.spyOn(c.api, 'invite').mockImplementation(async (householdId, email, role, action) => {
    if (!action?.current()) throw new Error('Inactive invitation');
    action.delivered = delivered;
    return {householdId,email,role,invitationCode:'one-time-code',invitationId:'issued',expiresAt:new Date(Date.now()+60000).toISOString()};
  });
  const share = jest.spyOn(Share, 'share').mockResolvedValue({action: Share.sharedAction, activityType: undefined});
  jest.spyOn(c.api, 'exportAccount').mockImplementation(async (reviewed, action) => {
    if (reviewed.id !== account.id || !action?.current()) throw new Error('Inactive export');
    return '{"format":"test"}';
  });
  jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.());
  try {
    await act(async () => { await c.login('owner','test'); });
    await press('Settings');
    await press('Load account details');
    await press('Invite Owner to House');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'New Owner email',secureTextEntry:false}).props.onChangeText('a@example.test');
    });
    await press('Create Owner invitation');
    expect(send).toHaveBeenCalledTimes(1);
    expect(text()).toContain('one-time-code');
    expect(delivered).toHaveBeenCalledTimes(1);
    await press('Back to account');
    await press('Export personal data');
    expect(share).toHaveBeenCalledWith({title:'LumenSight account',message:'{"format":"test"}'});
  } finally {
    await act(async () => {renderer.unmount();});
    jest.restoreAllMocks();
  }
});

async function authenticatorFixture(storage?: Map<string, string>) {
  const listeners = jest.spyOn(AppState, 'addEventListener');
  const {controller: c, renderer, press, text, saved} = await settingsFixture(storage);
  const date = new Date().toISOString();
  const setup = {
    replacementId: 'ae5d7052-cffa-4018-89f2-159c897ac103', totpSecret: 'A'.repeat(32),
    recoveryCodes: Array.from({length:8}, (_,i) => 'ABCDE-12345-ABCDE-1234' + i),
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  };
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  jest.spyOn(c.api, 'account').mockResolvedValue({
    id: 'user', email: 'owner@test.invalid', createdAt: date, review: 'receipt',
    sessions: [{id:'ours',current:true,client:'mobile',createdAt:date,expiresAt:date}], households: [],
  });
  const prepare = jest.spyOn(c.api, 'prepareAuthenticatorReplacement').mockResolvedValue(setup);
  const cancel = jest.spyOn(c.api, 'cancelAuthenticatorReplacement').mockResolvedValue(true);
  const replace = jest.spyOn(c.api, 'replaceAuthenticator').mockResolvedValue('replaced');
  const status = jest.spyOn(c.api, 'authenticatorReplacementStatus').mockResolvedValue('replaced');
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.());
  const share = jest.spyOn(Share, 'share');
  const secret = (accessibilityLabel:string) => renderer.root.findByProps({accessibilityLabel, secureTextEntry:true});
  const write = async (label:string, value:string) => {
    await act(async () => { secret(label).props.onChangeText(value); });
  };
  const proof = async (current = 'ABCDE-12345-ABCDE-1234F') => {
    await write('Current password', 'password');
    await write('Current authenticator or old recovery code', current);
    await write('New authenticator code', '001234');
  };
  const change = async (value: 'active' | 'background') => {
    await act(async () => {
      for (const [event, listener] of listeners.mock.calls) if (event === 'change') listener(value);
    });
  };
  const close = async () => {
    await act(async () => { renderer.unmount(); });
    jest.restoreAllMocks();
  };
  await act(async () => { await c.login('owner','test'); });
  await press('Settings');
  await press('Load account details');
  await press('Replace authenticator');
  return {c, renderer, press, text, saved, setup, prepare, cancel, replace, status, dialog, share, secret, write, proof, change, close};
}

test('authenticator recovery shows codes once and supports returning from the same phone’s authenticator app', async () => {
  const {renderer, press, text, saved, setup, prepare, replace, dialog, share, secret, proof, write, change, close} =
    await authenticatorFixture();
  try {
    expect(prepare).not.toHaveBeenCalled();
    await press('Prepare new authenticator');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(text()).toContain(setup.totpSecret);
    for (const code of setup.recoveryCodes) expect(text()).toContain(code);
    await press('I saved my new recovery codes');
    expect(text()).not.toContain(setup.totpSecret);
    expect(text()).not.toContain('ABCDE-');
    const submit = () => renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel:'Replace authenticator'});
    expect(submit().props.disabled).toBe(true);
    await proof('123456');
    await write('New authenticator code','12345');
    expect(submit().props.disabled).toBe(true);
    await change('background');
    await change('active');
    for (const label of ['Current password','Current authenticator or old recovery code','New authenticator code'])
      expect(secret(label).props.value).toBe('');
    expect(prepare).toHaveBeenCalledTimes(1);
    await proof();
    dialog.mockImplementationOnce((_title, _message, buttons) => buttons?.[0]?.onPress?.());
    await press('Replace authenticator');
    expect(replace).not.toHaveBeenCalled();
    expect(dialog.mock.calls[0]?.[1]).toMatch(/other coordinator sessions/i);
    expect(dialog.mock.calls[0]?.[1]).toMatch(/pairings/i);
    await press('Replace authenticator');
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith({
      replacementId:setup.replacementId, password:'password', code:'ABCDE-12345-ABCDE-1234F', newCode:'001234',
    }, expect.objectContaining({current:expect.any(Function)}));
    expect(text()).toMatch(/Authenticator replaced/);
    expect(text()).toContain('Load account details');
    expect([...saved.values()].join(' ')).not.toMatch(/AAAAAA|ABCDE-|password|001234|ae5d7052/);
    expect(share).not.toHaveBeenCalled();
  } finally { await close(); }
});

test('authenticator setup is hidden on background, cleared on cancel or settings dismissal and never restored', async () => {
  const {press, text, setup, prepare, cancel, replace, change, close} = await authenticatorFixture();
  try {
    await press('Prepare new authenticator');
    await change('background');
    await change('active');
    expect(text()).not.toContain(setup.totpSecret);
    expect(text()).not.toContain('ABCDE-');
    expect(cancel).not.toHaveBeenCalled();
    await press('Prepare new authenticator');
    await press('Cancel setup');
    expect(cancel).toHaveBeenCalledWith(setup.replacementId, expect.objectContaining({current:expect.any(Function)}));
    expect(text()).not.toContain(setup.totpSecret);
    await press('Replace authenticator');
    await press('Prepare new authenticator');
    await press('I saved my new recovery codes');
    cancel.mockResolvedValueOnce(false);
    await press('Cancel setup');
    expect(text()).toMatch(/could not confirm cancellation/i);
    await press('Replace authenticator');
    await press('Prepare new authenticator');
    await press('Done · Close settings');
    await press('Settings');
    await press('Load account details');
    expect(text()).not.toContain(setup.totpSecret);
    expect(text()).not.toContain('ABCDE-');
    expect(prepare).toHaveBeenCalledTimes(4);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(replace).not.toHaveBeenCalled();
  } finally { await close(); }
});

test('authenticator proof failure clears secrets, allows deliberate correction and discards expired setups', async () => {
  const {press, text, replace, secret, proof, close} = await authenticatorFixture();
  try {
    replace.mockRejectedValueOnce(new ApiError(403,'Enter a fresh code.','invalid_new_totp'))
      .mockRejectedValueOnce(new ApiError(409,'Setup expired.','replacement_changed'));
    await press('Prepare new authenticator');
    await press('I saved my new recovery codes');
    await proof('123456');
    await press('Replace authenticator');
    expect(text()).toContain('Enter a fresh code.');
    for (const label of ['Current password','Current authenticator or old recovery code','New authenticator code'])
      expect(secret(label).props.value).toBe('');
    await proof();
    await press('Replace authenticator');
    expect(text()).toContain('Setup expired.');
    expect(text()).toContain('Prepare new authenticator');
    expect(text()).not.toContain('ABCDE-');
    expect(replace).toHaveBeenCalledTimes(2);
  } finally { await close(); }
});

test('authenticator uncertain completion only offers a status check and accepts positive confirmation', async () => {
  const {press, text, setup, replace, status, proof, close} = await authenticatorFixture();
  try {
    replace.mockResolvedValueOnce('pending');
    status.mockResolvedValueOnce('unavailable');
    await press('Prepare new authenticator');
    await press('I saved my new recovery codes');
    await proof();
    await press('Replace authenticator');
    for (let i = 0; i < 2; i++) {
      expect(text()).toMatch(/keep this sign-in open/i);
      expect(text()).not.toMatch(/Cancel setup|Authenticator replaced|New authenticator code/);
      await press('Check replacement status');
    }
    expect(status).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledWith(setup.replacementId, expect.objectContaining({current:expect.any(Function)}));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Authenticator replaced');
  } finally { await close(); }
});

test('authenticator preparation and confirmation cannot outlive the foreground that requested them', async () => {
  const {press, text, setup, prepare, replace, dialog, proof, change, close} = await authenticatorFixture();
  try {
    const pending = deferred<typeof setup>();
    prepare.mockImplementationOnce(() => pending.promise);
    await press('Prepare new authenticator');
    await change('background');
    await act(async () => { pending.resolve(setup); });
    await change('active');
    expect(text()).not.toContain(setup.totpSecret);
    await press('Prepare new authenticator');
    await press('I saved my new recovery codes');
    await proof();
    dialog.mockImplementationOnce(() => undefined);
    await press('Replace authenticator');
    await change('background');
    await change('active');
    await act(async () => { dialog.mock.calls.at(-1)?.[2]?.[1]?.onPress?.(); });
    expect(replace).not.toHaveBeenCalled();
    expect(text()).not.toMatch(/Authenticator replaced|ABCDE-/);
  } finally { await close(); }
});

test('authenticator setup expires without polling or retaining a stale key', async () => {
  const {press, text, setup, prepare, cancel, replace, status, close} = await authenticatorFixture();
  jest.useFakeTimers();
  try {
    await press('Prepare new authenticator');
    await act(async () => { jest.advanceTimersByTime(599999); });
    expect(text()).toContain(setup.totpSecret);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(text()).not.toContain(setup.totpSecret);
    expect(text()).not.toContain('ABCDE-');
    expect(text()).toContain('Setup expired');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
    await close();
  }
});

test('authenticator completion while backgrounded offers a manual check without another write', async () => {
  const {press, text, replace, status, proof, change, close} = await authenticatorFixture();
  try {
    const pending = deferred<'replaced'>();
    replace.mockImplementationOnce(() => pending.promise);
    await press('Prepare new authenticator');
    await press('I saved my new recovery codes');
    await proof();
    await press('Replace authenticator');
    await change('background');
    await act(async () => { pending.resolve('replaced'); });
    await change('active');
    expect(text()).not.toMatch(/Authenticator replaced|New authenticator code|ABCDE-/);
    expect(status).not.toHaveBeenCalled();
    await press('Check replacement status');
    expect(text()).toContain('Authenticator replaced');
    expect(status).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  } finally { await close(); }
});

test('authenticator restart with the same phone storage never restores a proof or resumes a replacement', async () => {
  const first = await authenticatorFixture();
  try {
    await first.press('Prepare new authenticator');
    await first.press('I saved my new recovery codes');
    await first.proof();
  } finally { await first.close(); }
  const second = await authenticatorFixture(first.saved);
  try {
    expect(second.text()).toContain('Prepare new authenticator');
    expect(second.text()).not.toMatch(/ABCDE-|Current password|New authenticator code|Check replacement status/);
    expect([...second.saved.values()].join(' ')).not.toMatch(/AAAAAA|ABCDE-|password|001234|ae5d7052/);
    expect(second.prepare).not.toHaveBeenCalled();
    expect(second.replace).not.toHaveBeenCalled();
    expect(second.status).not.toHaveBeenCalled();
  } finally { await second.close(); }
});

test('authenticator rejected due to an expired token offers explicit refresh and requires fresh setup', async () => {
  const {press, text, replace, proof, prepare, close} = await authenticatorFixture();
  try {
    replace.mockRejectedValueOnce(new ApiError(401,'Use Refresh account.','unauthorized'));
    await press('Prepare new authenticator');
    await press('I saved my new recovery codes');
    await proof();
    await press('Replace authenticator');
    expect(text()).not.toMatch(/New authenticator code|ABCDE-/);
    await press('Refresh account');
    await press('Replace authenticator');
    expect(text()).toContain('Prepare new authenticator');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  } finally { await close(); }
});

async function savedPhone() {
  const f = nativeFixture();
  const existing = new Spool(f.native);
  await existing.open();
  for (const id of ['first', 'second']) {
    const pass = await existing.start(id, id === 'first' ? undefined : 'https://second.test/tenant');
    await existing.append(pass.capture_id,'frame',0,Uint8Array.of(1,2),{});
    if (id === 'second') await existing.finish(pass.capture_id);
  }
  jest.mocked(f.native.invoke).mockClear();
  return f;
}

test('signed-out Settings reviews every coordinator with no camera and confirms local-only deletion', async () => {
  const f = await savedPhone();
  const {renderer,press,text,controller:c} = await settingsFixture(undefined,f.native);
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    await press('Settings');
    await press('Saved mapping passes');
    expect(text()).toContain('first');
    expect(text()).toContain('second');
    expect(text()).toContain('https://second.test/tenant');
    expect(text()).toContain('Interrupted');
    expect(text()).toContain('Finished');
    const discard = () => renderer.root.findAllByProps({accessibilityLabel:'Discard from phone',accessibilityRole:'button'})[0];
    await act(async () => { discard()?.props.onPress(); });
    expect(dialog.mock.lastCall?.[1]).toMatch(/already accepted/);
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(c.mapping.savedPasses).toHaveLength(2);
    await act(async () => { discard()?.props.onPress(); });
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(c.mapping.savedPasses).toHaveLength(1);
    expect(text()).toContain('Saved pass removed from this phone');
    expect(jest.mocked(f.native.invoke).mock.calls.every(([op]) =>
      !op.startsWith('capture.') && op !== 'crypto.decrypt' && op !== 'http.request')).toBe(true);
    expect(f.native.subscribe).not.toHaveBeenCalled();
    const restart = new Spool(f.native);
    await restart.open();
    expect(restart.summaries).toEqual(c.mapping.savedPasses);
    await press('Back to Settings');
    expect(text()).toContain('Open quick guide');
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('saved pass search and interruption filter work offline and never select another coordinator for upload', async () => {
  const f = await savedPhone();
  const {renderer,press,text,controller:c} = await settingsFixture(undefined,f.native);
  try {
    await press('Settings');
    await press('Saved mapping passes');
    const passes = c.mapping.savedPasses;
    const pass = passes.find(p => p.home_id === 'second');
    if (!pass) throw new Error('Missing saved pass');
    const search = async (term:string) => act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Search saved passes'}).props.onChangeText(term);
    });
    expect(text()).toContain('2 of 2 passes · 2 pending frames');
    await search(' TENANT ');
    expect(text()).toContain('1 of 2 passes · 1 pending frame');
    expect(text()).not.toContain('first');
    await press('Show interrupted only');
    expect(text()).toContain('No matching saved passes.');
    expect(text()).not.toContain('Discard from phone');
    await press('Clear search');
    expect(text()).toContain('first');
    expect(text()).not.toContain('second.test');
    await press('Show all passes');
    await search(pass.capture_id);
    expect(text()).toContain('second.test');
    expect(text()).not.toContain('first');
    expect(c.mapping.savedPasses).toEqual(passes);
    expect(jest.mocked(f.native.invoke).mock.calls.every(([op]) =>
      !op.startsWith('capture.') && op !== 'crypto.decrypt' && op !== 'http.request')).toBe(true);
  } finally { await act(async () => { renderer.unmount(); }); }
});

test.each([false,true])('deletion reviews saved passes and warns when storage cannot be checked, unavailable %s', async unavailable => {
  const f = await savedPhone();
  if (unavailable) f.files.set('capture-spool/spool.json','!');
  const {renderer,press,text,controller:c} = await settingsFixture(undefined,f.native);
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([]);
  jest.spyOn(c.api,'account').mockResolvedValue({
    id:'user', email:'alice@example.test', createdAt:'2026-12-25T00:00:00Z',review:'fresh',
    sessions:[],households:[],
  });
  const deletion = jest.spyOn(c.api,'deleteAccount').mockResolvedValue();
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  try {
    await act(async () => { await c.login('user','password'); });
    await press('Settings');
    await press('Load account details');
    await press('Review account deletion');
    const expected = unavailable ? /could not check saved passes/i : /2 saved passes/i;
    expect(text()).toMatch(expected);
    const field = (accessibilityLabel:string) => renderer.root.findByProps({accessibilityLabel});
    await act(async () => {
      field('Type your account email').props.onChangeText('alice@example.test');
      field('Current password').props.onChangeText('private');
      field('Authenticator or recovery code').props.onChangeText('123456');
    });
    await press('Delete account permanently');
    expect(dialog.mock.lastCall?.[1]).toMatch(expected);
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(deletion).not.toHaveBeenCalled();
    await press('Review saved passes');
    expect(text()).not.toContain('Current password');
    if (unavailable) expect(text()).toMatch(/Retry storage check/);
    else expect(text()).toContain('Interrupted');
    expect([...f.files.keys()].filter(path => path.endsWith('.sealed'))).toHaveLength(2);
  } finally {
    dialog.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('Home opens the flagged device first, isolates filters and reflects new readings without a command', async () => {
  const {renderer, runtime, light, room, press, text, tab, write} = await propertyFixture();
  const lights = Array.from({length:6}, (_,index) => ({
    ...light,id:'l'+index,name:'Lamp '+index,entity:'light.'+index,connected: index !== 2,
    desiredOn:index === 4,
  }));
  const camera: Runtime['cameras'][number] = {id:'c', name:'Side entrance', state:'online',observedAt:Date.now(),
    calibrated:false, cloudEnabled:false,cloudActive:null};
  const changed = {...runtime,lights,cameras:[camera],sections:[{...room,uncertain:true}],eventSequence:9};
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](changed); });
    expect(text()).toContain('Needs attention');
    expect(text()).toContain('Lamp 2');
    expect(text()).toContain('Lamp 4');
    await press('Lamp 4 · Off reported, on requested');
    expect(text().indexOf('Lamp 4')).toBeLessThan(text().indexOf('Lamp 2'));
    expect(text().indexOf('Lamp 2')).toBeLessThan(text().indexOf('Lamp 0'));
    await press('Show flagged only');
    expect(text()).not.toContain('Lamp 0');
    expect(text()).toContain('Lamp 4');
    const search = () => renderer.root.findByProps({accessibilityLabel:'Search lights'});
    await act(async () => { search().props.onChangeText('LAMP 2'); });
    expect(text()).not.toContain('Lamp 4');
    expect(text()).toContain('Lamp 2');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...changed,eventSequence:10,
      lights:lights.map(l => ({...l,connected:true}))}); });
    expect(text()).toContain('No matching results');
    await press('Show all');
    expect(text()).toContain('Lamp 2');
    await tab('Home');
    await press('Side entrance · Calibration needed');
    expect(text()).toContain('Last report');
    await tab('Home');
    await press('Study · Uncertain count');
    expect(text()).toContain('Reconcile Study');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Home and flagged cameras distinguish queued, unconfirmed and failed calibration from a confirmed fit', async () => {
  const {renderer, runtime, text, press, tab} = await propertyFixture();
  const camera = {state:'online', last_frame_at:Date.now(), calibrated:true, cloud_inference_enabled:false};
  const {cameras} = parseRuntime(runtimeWire({cameras:[
    {...camera, id:'ok', name:'Porch', eye_calibrated:true, calibration_status:'applied'},
    {...camera, id:'queued', name:'Gate', eye_calibrated:true, calibration_status:'queued'},
    {...camera, id:'unknown', name:'Garage', eye_calibrated:null},
    {...camera, id:'omitted', name:'Shed'},
    {...camera, id:'floor', name:'Hallway', eye_calibrated:false},
    {...camera, id:'failed', name:'Stairs', eye_calibrated:true, calibration_status:'rejected'},
    {...camera, id:'unseen', name:'Loft', last_frame_at:null, calibration_status:'queued'},
  ]}));
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime, eventSequence:2, cameras}); });
    expect(text()).toContain('Gate · Awaiting calibration');
    expect(text()).toContain('Garage · Eye height unconfirmed');
    expect(text()).toContain('Shed · Eye height unconfirmed');
    expect(text()).toContain('Hallway · Calibration needed');
    expect(text()).toContain('Stairs · Calibration needed');
    expect(text()).toContain('Loft · No frame reported');
    expect(text()).not.toContain('Porch');
    await tab('Cameras');
    await press('Show flagged only');
    expect(text()).toContain('6 of 7');
    expect(text()).toContain('Gate');
    expect(text()).toContain('Garage');
    expect(text()).not.toContain('Porch');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('camera alerts show the last safe remedy, fall back for legacy reports and clear on recovery', async () => {
  const {renderer, text, press, tab, write} = await propertyFixture();
  const viewer:Home = {id:'a',name:'Main house',role:'viewer',lifecycle:'shadow',edgeOnline:true};
  const update = (sequence:number, state:string, health_issue:unknown) => {
    const camera = {state, health_issue, last_frame_at:Date.now(), calibrated:true, eye_calibrated:true,
      cloud_inference_enabled:true};
    const value = parseRuntime(runtimeWire({
      home_id:viewer.id,world_revision:2,config_revision:7,event_sequence:sequence,
      cameras:[{...camera,id:'cam',name:'Patio'}],
    }));
    return act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...value,home:viewer}); });
  };
  try {
    await update(2,'degraded','processing_busy');
    const search = () => renderer.root.findByProps({accessibilityLabel:'Search this property'});
    await act(async () => { search().props.onChangeText('backlog PATIO'); });
    expect(text()).toContain('Camera · Patio · cam');
    await press('Clear search');
    await press('Patio · Processing backlog');
    expect(text()).toContain('Last reported issue · Processing backlog');
    expect(text()).toContain('Check its CPU and memory use');
    expect(text()).toMatch(/Processing\s+unconfirmed/);
    expect(text()).not.toContain('Disable cloud inference');
    await update(3,'degraded','inference_failed');
    expect(text()).toContain('Local inference failed');
    expect(text()).toContain('Check the RTMO model');
    expect(text()).not.toContain('Processing backlog');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[3]('Live updates paused'); });
    expect(text()).toContain('Last reported issue · Local inference failed');
    await update(4,'offline','rtsp://private.invalid');
    expect(text()).not.toMatch(/Last reported issue|private.invalid|RTMO/);
    await tab('Home');
    expect(text()).toContain('Patio · Camera offline');
    await update(5,'online','inference_failed');
    expect(text()).not.toMatch(/Local inference failed|Needs attention/);
    await tab('Cameras');
    expect(text()).not.toContain('Last reported issue');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a Viewer can filter and inspect reported status while all mutation controls remain absent', async () => {
  const {renderer, controller:c, runtime, text, tab, write} = await propertyFixture();
  const home:Home = {id:'a',name:'Main house',role:'viewer',lifecycle:'shadow',edgeOnline:true};
  const camera:Runtime['cameras'][number] = {id:'entry',name:'Entry',state:'offline',
    observedAt:null,calibrated:true,cloudEnabled:false,cloudActive:null};
  jest.mocked(c.api.runtime).mockResolvedValue({...runtime,home,cameras:[camera]});
  try {
    await act(async () => { await c.select(home); });
    await tab('Home');
    expect(text()).not.toContain('Enable automation');
    await tab('Lights');
    expect(text()).toContain('Desk lamp');
    expect(text()).toContain('Reported');
    expect(text()).not.toMatch(/Force On|Resume Auto|Classify as/);
    await tab('Cameras');
    expect(text()).toContain('Cloud permission');
    expect(text()).not.toContain('Enable cloud inference');
    await tab('People');
    expect(text()).toContain('Study');
    expect(text()).not.toContain('Reconcile');
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
    await tab('Map');
    expect(text()).not.toMatch(/Start mapping pass|Retry upload|Cancel and delete pass|Pair local edge/);
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('muting Home alerts does not hide disconnected or uncertain readings from individual tabs', async () => {
  const {renderer, runtime, light, room, press, text, tab} = await propertyFixture();
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:3,
      lights:[{...light,connected:false}],sections:[{...room,uncertain:true}]}); });
    expect(text()).toContain('Desk lamp · Disconnected');
    expect(text()).toContain('Study · Uncertain count');
    await press('Settings');
    for (const label of ['Controller connection','Automation changes']) {
      const toggle = renderer.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === label);
      await act(async () => { toggle?.props.onValueChange(false); });
    }
    await press('Done · Close settings');
    expect(text()).not.toContain('Desk lamp · Disconnected');
    expect(text()).not.toContain('Study · Uncertain count');
    expect(text()).toContain('Some Home alerts are muted');
    await tab('Lights');
    await press('Show flagged only');
    expect(text()).toContain('Disconnected');
    await tab('People');
    await press('Show flagged only');
    expect(text()).toContain('Uncertainty reported');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a count draft belongs to the original section when filtering and sorting by attention', async () => {
  const {renderer, runtime, room, press, tab, write} = await propertyFixture();
  try {
    await tab('People');
    const field = () => renderer.root.findByProps({accessibilityLabel:'Correct count for Study'});
    await act(async () => { field().props.onChangeText('7'); });
    await press('Show flagged only');
    expect(renderer.root.findAllByProps({accessibilityLabel:'Correct count for Study'})).toHaveLength(0);
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:5,
      sections:[{...room,id:'other',name:'Bedroom',uncertain:true},{...room,count:3}]}); });
    await press('Show all');
    expect(field().props.value).toBe('7');
    expect(renderer.root.findByProps({accessibilityLabel:'Correct count for Bedroom'}).props.value).toBe('2');
    await act(async () => { field().props.onChangeText('07'); });
    await press('Show flagged only');
    for (const count of [7, 8]) {
      await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime, eventSequence:count,
        sections:[{...room, count}]}); });
    }
    await press('Show all');
    expect(field().props.value).toBe('8');
    expect(write).not.toHaveBeenCalled();
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('sign-in, Settings and verification start with independent scroll positions', async () => {
  const {controller, renderer, press, text} = await settingsFixture();
  jest.spyOn(controller.api, 'login').mockResolvedValue('challenge');
  // The native scroll view owns the offset, which can hide controls after reading the invitation.
  const viewport = () => renderer.root.findByType(ScrollView);
  const email = () => renderer.root.findByProps({accessibilityLabel:'Email', secureTextEntry:false});
  try {
    await press('No thanks');
    const initial = viewport();
    await act(async () => { email().props.onChangeText('invited@example.test'); });
    expect(viewport()).toBe(initial);
    await press('Settings');
    const settings = viewport();
    expect(settings).not.toBe(initial);
    await press('Done · Close settings');
    const signIn = viewport();
    expect(signIn).not.toBe(settings);
    expect(email().props.value).toBe('invited@example.test');
    await act(async () => { await controller.login('invited@example.test', 'test'); });
    expect(text()).toContain('Two-factor verification');
    expect(viewport()).not.toBe(signIn);
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('an invited first-time user can find enrollment and reach acceptance directly from a genuinely empty list', async () => {
  const {controller:c,renderer,press,text} = await settingsFixture();
  const account: AccountOverview = {id:'user', email:'invited@example.test', createdAt:'2026-01-01',
    sessions:[], households:[], review:'review'};
  const home: Home = {id:'cabin',name:'Cabin',role:'viewer',lifecycle:'shadow',edgeOnline:true};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  const properties = jest.spyOn(c.api,'homes').mockResolvedValueOnce([]).mockResolvedValue([home]);
  jest.spyOn(c.api,'account').mockResolvedValue(account);
  const join = jest.spyOn(c.api,'acceptInvitation').mockResolvedValue({householdId:'family',role:'viewer'});
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  try {
    for (const part of ['HTTPS','Studio','Create owner account','invited email','pairing']) expect(text()).toContain(part);
    await act(async () => { await c.login('invited@example.test','test'); });
    await press('Accept invitation');
    expect(text()).toContain('invited@example.test');
    const type = (code:string) => act(async () => {
      renderer.root.findByProps({accessibilityLabel:'One-time invitation',secureTextEntry:true}).props.onChangeText(code);
    });
    await type('old');
    await press('Join household');
    await type('updated-code');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(join).not.toHaveBeenCalled();
    await press('Join household');
    expect(dialog.mock.lastCall?.[1]).toContain('Owner');
    expect(dialog.mock.lastCall?.[1]).not.toContain('updated-code');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(join).toHaveBeenCalledWith('updated-code',expect.anything());
    expect(text()).toContain('Invitation accepted');
    expect(text()).toContain('Viewer');
    expect(properties).toHaveBeenCalledTimes(2);
    await press('Done · Close settings');
    expect(text()).toContain('Cabin · viewer');
  } finally { dialog.mockRestore(); await act(async () => {renderer.unmount();}); }
});

test('an accepted invitation stays confirmed when the refreshed list restores the previously selected property', async () => {
  const {controller: c, renderer, press, text, saved} = await settingsFixture();
  const home: Home = {id:'returning', name:'Family', role:'viewer', lifecycle:'shadow', edgeOnline:false};
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValueOnce([]).mockResolvedValue([home]);
  jest.spyOn(c.mapping, 'select').mockResolvedValue();
  jest.spyOn(c.api, 'runtime').mockResolvedValue({homeId:home.id, lifecycle:'shadow', eventSequence:2,
    worldRevision:3, configRevision:5, edge:{state:'offline', online:false, observedAt:null}, lights:[], cameras:[], sections:[]});
  const account = jest.spyOn(c.api, 'account').mockResolvedValue({id:'user', email:'family@example.test',
    createdAt:'2026-01-01', sessions:[], households:[], review:'review'});
  const join = jest.spyOn(c.api, 'acceptInvitation').mockResolvedValue({householdId:'family', role:'viewer'});
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.());
  try {
    await act(async () => { await c.login('invited@example.test', 'test'); });
    saved.set('lumen_selected_home_id', home.id);
    await press('Accept invitation');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'One-time invitation',secureTextEntry:true}).props.onChangeText('accepted-code');
    });
    await press('Join household');
    expect(join).toHaveBeenCalledTimes(1);
    expect(c.getSnapshot().home?.id).toBe(home.id);
    expect(text()).toContain('Invitation accepted');
    expect(text()).not.toContain('Join household');
    expect(account).toHaveBeenCalledTimes(2);
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

async function changeAccountRole(c: Controller) {
  const home: Home = {id: 'role-change', name: 'Family', role: 'owner', lifecycle: 'shadow', edgeOnline: false};
  const runtime: Runtime = {homeId:home.id, lifecycle:'shadow', eventSequence:2,
    worldRevision:3, configRevision:5, edge:{state:'offline', online:false, observedAt:null}, lights:[], cameras:[], sections:[]};
  jest.spyOn(c.mapping, 'select').mockResolvedValue();
  jest.spyOn(c.api, 'runtime').mockResolvedValue(runtime);
  await act(async () => { await c.select(home); });
  const stream = jest.mocked(watch).mock.lastCall?.[2];
  if (!stream) throw new Error('Expected a live property subscription');
  let sequence = runtime.eventSequence;
  return async (role: Home['role']) => {
    await act(async () => { stream({...runtime, eventSequence: ++sequence, home: {...home, role}}); });
    expect(c.getSnapshot().home?.role).toBe(role);
  };
}

test('live property access changes preserve in-flight account setup and its final receipt', async () => {
  const {c, text, press, setup, prepare, replace, proof, close} = await authenticatorFixture();
  try {
    const change = await changeAccountRole(c);
    const opening = deferred<typeof setup>();
    prepare.mockImplementationOnce(() => opening.promise);
    await press('Prepare new authenticator');
    await change('viewer');
    await act(async () => { opening.resolve(setup); });
    expect(text()).toContain(setup.totpSecret);
    await press('I saved my new recovery codes');
    await proof();
    const confirming = deferred<'replaced'>();
    replace.mockImplementationOnce(() => confirming.promise);
    await press('Replace authenticator');
    await change('manager');
    await act(async () => { confirming.resolve('replaced'); });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Authenticator replaced.');
    expect(text()).toContain('Load account details');
    expect(text()).not.toMatch(/ABCDE-|Active sessions/);
    await change('viewer');
    expect(text()).toContain('Authenticator replaced.');
    expect(text()).not.toContain('Property access changed.');
  } finally { await close(); }
});

test('a role downgrade closes a household review and invalidates the pending invitation', async () => {
  const {c, renderer, press, text, dialog, close} = await authenticatorFixture();
  try {
    const change = await changeAccountRole(c);
    await press('Back to account');
    const prior = await c.api.account();
    jest.mocked(c.api.account).mockResolvedValue({...prior, households: [{
      id: 'family', role: 'owner', name: 'Family', outcome: 'transfer',
      properties: [{id: 'role-change', name: 'Family', paired: true}],
    }]});
    await press('Refresh account');
    const invite = jest.spyOn(c.api, 'invite');
    await press('Invite member to Family');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Member email'}).props.onChangeText('person@example.test');
    });
    dialog.mockImplementationOnce(() => undefined);
    await press('Create Viewer invitation');
    const confirm = dialog.mock.lastCall?.[2]?.[1]?.onPress;
    expect(confirm).toBeDefined();
    await change('viewer');
    await act(async () => { confirm?.(); });
    expect(invite).not.toHaveBeenCalled();
    expect(text()).toContain('Property access changed.');
    expect(text()).toContain('Load account details');
    expect(text()).not.toMatch(/Invite member|Create Viewer invitation|Manage access to/);
  } finally { await close(); }
});

test.each(['downloading', 'installing', 'pending', 'ready'] as const)('phone reset availability during %s', async apkPhase => {
  const settings = new PhoneSettings({read: async () => null, write: async () => {}, delete: async () => {}});
  jest.spyOn(settings, 'getSnapshot').mockReturnValue({...settings.getSnapshot(), busy: false, apkPhase});
  let view: ReactTestRenderer | undefined;
  try {
    await act(async () => { view = create(<SettingsPanel settings={settings} updateOnly={false} mappingBusy={false}/>); });
    const reset = view?.root.findByProps({accessibilityRole:'button', accessibilityLabel:'Restore default preferences'});
    expect(reset?.props.disabled).toBe(apkPhase !== 'ready');
  } finally {
    await act(async () => { view?.unmount(); });
    settings.dispose();
  }
});

test('a live role change during a join preserves its confirmed receipt and retires the old account review', async () => {
  const {c, renderer, press, text, close} = await authenticatorFixture();
  try {
    const change = await changeAccountRole(c);
    const joining = deferred<{householdId: string; role: 'viewer'}>();
    const accept = jest.spyOn(c.api, 'acceptInvitation').mockReturnValue(joining.promise);
    await press('Back to account');
    await press('Accept invitation');
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'One-time invitation', secureTextEntry:true}).props.onChangeText('pending-code');
    });
    await press('Join household');
    await change('viewer');
    await act(async () => { joining.resolve({householdId:'family', role:'viewer'}); });
    expect(accept).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Invitation accepted.');
    expect(text()).toContain('Load account details');
    expect(text()).not.toMatch(/Join household|pending-code|Active sessions/);
  } finally { await close(); }
});

test('account setup codes stay visible across a property access change while Settings stays open', async () => {
  const {c, text, press, setup, proof, close} = await authenticatorFixture();
  try {
    const home: Home = {id: 'role-change', name: 'Family', role: 'owner', lifecycle: 'shadow', edgeOnline: false};
    jest.spyOn(c.mapping, 'select').mockResolvedValue();
    jest.spyOn(c.api, 'runtime').mockResolvedValue({homeId:home.id, lifecycle:'shadow', eventSequence:2,
      worldRevision:3, configRevision:5, edge:{state:'offline', online:false, observedAt:null}, lights:[], cameras:[], sections:[]});
    await act(async () => { await c.select(home); });
    await press('Prepare new authenticator');
    await act(async () => { await c.select({...home, role: 'viewer'}); });
    expect(text()).toContain(setup.totpSecret);
    for (const code of setup.recoveryCodes) expect(text()).toContain(code);
    await press('I saved my new recovery codes');
    expect(text()).not.toContain(setup.totpSecret);
    await proof();
    await press('Replace authenticator');
    expect(text()).toContain('Authenticator replaced.');
  } finally { await close(); }
});

test('an empty property search offers clearing the filter without implying the account needs an invitation', async () => {
  const {controller:c,renderer,text} = await settingsFixture();
  const home: Home = {id:'cabin',name:'Cabin',role:'viewer',lifecycle:'shadow',edgeOnline:true};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([home,{...home,id:'another'}]);
  try {
    await act(async () => { await c.login('user','password'); });
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'Search properties'}).props.onChangeText('absent'); });
    expect(text()).toContain('No matching properties');
    expect(text()).not.toContain('Accept invitation');
  } finally { await act(async () => {renderer.unmount();}); }
});

test('a failed property list request keeps sign-out and retry available without claiming the home list is empty', async () => {
  const {controller: c,renderer,press,text} = await settingsFixture();
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockRejectedValueOnce(new Error('Connection unavailable')).mockResolvedValue([]);
  try {
    await act(async () => { await c.login('user', 'password'); });
    expect(text()).toContain('Property list unavailable');
    expect(text()).not.toContain('No properties are available');
    expect(text()).not.toContain('Accept invitation');
    expect(text()).toContain('Sign out');
    await press('Refresh properties');
    expect(text()).toContain('No properties are available');
    expect(text()).not.toContain('Property list unavailable');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('a stale property stream never claims there are no flagged items', async () => {
  const {renderer,text,runtime} = await propertyFixture();
  const listener = jest.mocked(watch).mock.lastCall;
  try {
    await act(async () => { listener?.[3]('Live'); });
    expect(text()).toContain('No flagged items in the latest readings');
    await act(async () => { listener?.[3]('Live updates paused'); });
    expect(text()).toContain('Refresh property state');
    expect(text()).not.toContain('No flagged items');
    expect(text()).toContain('Last known readings');
    await act(async () => {
      listener?.[3]('Live');
      listener?.[2]({...runtime,eventSequence:2,edge:{online:false,state:'offline',observedAt:null}});
    });
    expect(text()).toContain('Last known readings');
    expect(text()).not.toContain('No flagged items');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('automation confirmation identifies the property and revisions and a failed readback keeps refresh accessible', async () => {
  const {controller: c,renderer,press,text,write,runtime} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    if (text().includes('Property controls')) await press('Property controls');
    await press('Enable automation');
    expect(dialog.mock.lastCall?.[1]).toMatch(/Main house.*world 2.*config 7/i);
    jest.mocked(c.api.runtime).mockRejectedValueOnce(new Error('Connection lost'));
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('a', 'lifecycle', '', {
      lifecycle:'active', expected_config_revision:7, expected_world_revision:2,
    });
    expect(text()).toContain('Request accepted');
    expect(c.getSnapshot().needsRefresh).toBe(true);
    expect(renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel:'Enable automation'}).props.disabled).toBe(true);
    jest.mocked(c.api.runtime).mockResolvedValue({...runtime,eventSequence:3,lifecycle:'active'});
    await press('Refresh property state');
    expect(write).toHaveBeenCalledTimes(1);
    expect(c.getSnapshot().needsRefresh).toBe(false);
    expect(c.getSnapshot().runtime?.lifecycle).toBe('active');
  } finally { dialog.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('Check controller keeps the survey draft on the local revision until a different world or pass is confirmed', async () => {
  const f = nativeFixture();
  const {controller:c, renderer, press, text} = await settingsFixture(undefined, f.native);
  const home:Home = {id:'survey',name:'Studio',role:'manager',lifecycle:'shadow',edgeOnline:true};
  const runtime:Runtime = {homeId:home.id,lifecycle:'shadow',eventSequence:2,configRevision:3,worldRevision:2,
    lights:[],cameras:[],sections:[],edge:{online:false,state:'offline',observedAt:null}};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([home]);
  jest.spyOn(c.api,'runtime').mockResolvedValue(runtime);
  jest.spyOn(c.mapping,'access').mockResolvedValue({origin:'https://edge.test',token:'test'});
  const status = (revision:number) => ({status:200,body:encode(utf8(JSON.stringify({
    home_id:home.id, world_revision:revision, registration_required:true, rgb_depth_fallback:true, active_lease:true,
  })))});
  const request = jest.spyOn(platform,'invoke').mockResolvedValue(status(3));
  const coordinates = () => renderer.root.findByProps({accessibilityLabel:'Camera X Y Z in metres'});
  const enter = async (input:string) => act(async () => { coordinates().props.onChangeText(input); });
  const frame = async (sequence:number) => act(async () => {
    f.emit({type:'frame',capture_id:c.mapping.active,sequence,frame_id:'f'+sequence,timestamp_ns:sequence+1,
      rgb_bytes:'AQID',metadata:{pose_confidence:1,pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,sequence,0,0,1]}});
    await flush();
  });
  try {
    await act(async () => { await c.login('user','password'); await c.select(home); });
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'Map',accessibilityRole:'tab'}).props.onPress(); });
    await press('Pause uploads');
    await press('Start mapping pass');
    await frame(0);
    await enter('0 1.4 0');
    await press('Mark position A');
    await frame(1);
    await enter('2 1.4 0');
    const currentDraft = () => {
      expect(coordinates().props.value).toBe('2 1.4 0');
      expect(text()).toMatch(/SURVEY · WORLD\s+3/);
      expect(text()).not.toContain('Start a new pass');
    };
    currentDraft();
    const pending = deferred<unknown>();
    request.mockReturnValueOnce(pending.promise);
    await press('Check controller');
    try {
      expect(text()).toContain('Checking local controller');
      currentDraft();
    } finally { await act(async () => { pending.reject(new Error('Offline')); }); }
    expect(text()).toContain('Retry when the local edge is reachable');
    expect(text()).toMatch(/Last known world\s+3/);
    expect(text()).not.toContain('Configured');
    currentDraft();
    await press('Check controller');
    currentDraft();
    await press('Mark position B');
    await frame(2);
    expect(c.mapping.spool.passes[0]?.frames[2]?.metadata.survey_anchor)
      .toEqual({world_revision:3,position_m:[2,1.4,0]});
    await enter('2 1.4 2');
    request.mockResolvedValue(status(4));
    await press('Check controller');
    expect(text()).toMatch(/SURVEY · WORLD\s+4/);
    expect(text()).toContain('Start a new pass');
    expect(coordinates().props.value).toBe('');
    await enter('9 1 9');
    await act(async () => { await c.mapping.finish(false); });
    await press('Start mapping pass');
    expect(coordinates().props.value).toBe('');
    expect(text()).not.toContain('Start a new pass');
  } finally {
    request.mockRestore();
    await act(async () => { await c.mapping.finish(false); renderer.unmount(); });
  }
});

test('Map restores pasted and edited survey positions while navigating this pass', async () => {
  const device = nativeFixture();
  const {controller:c,renderer,press,text} = await settingsFixture(undefined,device.native);
  const home:Home = {id:'survey',name:'Studio',role:'manager',lifecycle:'shadow',edgeOnline:true};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([home]);
  jest.spyOn(c.api,'runtime').mockResolvedValue({homeId:home.id,lifecycle:'shadow',eventSequence:2,
    configRevision:3,worldRevision:1,lights:[],cameras:[],sections:[],edge:{online:false,state:'offline',observedAt:null}});
  jest.spyOn(c.mapping,'checkCapabilities').mockResolvedValue();
  jest.spyOn(c.mapping,'access').mockResolvedValue({origin:'https://edge.test',token:'test'});
  const tab = (accessibilityLabel:string) => act(async () => {
    renderer.root.findByProps({accessibilityRole:'tab',accessibilityLabel}).props.onPress();
  });
  const leave = async () => { await tab('Home'); await press('Mapping pass active · Return to Map'); };
  const field = (accessibilityLabel = 'Camera X Y Z in metres') => renderer.root.findByProps({accessibilityLabel});
  const frame = (sequence:number) => act(async () => {
    device.emit({type:'frame',capture_id:c.mapping.active,sequence,frame_id:'f'+sequence,timestamp_ns:sequence+1,
      rgb_bytes:'AQID',metadata:{pose_confidence:1,pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,sequence,0,0,1]}});
    await flush();
  });
  try {
    await act(async () => { await c.login('user','password'); await c.select(home); });
    await tab('Map');
    await press('Pause uploads');
    await press('Start mapping pass');
    await frame(0);
    const id = c.mapping.active;
    await press('Paste three positions');
    const input = '0 1.4 0\n2 1.4 0\n2 1.4 2';
    await act(async () => { field('Survey positions A, B and C').props.onChangeText(input); });
    await leave();
    expect(field('Survey positions A, B and C').props.value).toBe(input);
    await press('Use these positions');
    await press('Mark position A');
    await leave();
    expect(field().props.editable).toBe(false);
    await frame(1);
    await leave();
    expect(field().props.value).toBe('2 1.4 0');
    expect(text()).toContain('2 1.4 2');
    await act(async () => { field().props.onChangeText('2 1.5 0'); });
    await leave();
    expect(field().props.value).toBe('2 1.5 0');
    await press('Mark position B');
    await tab('Lights');
    await frame(2);
    await press('Mapping pass active · Return to Map');
    expect(field().props.value).toBe('2 1.4 2');
    expect(c.mapping.active).toBe(id);
    expect(c.mapping.spool.passes[0]?.frames.flatMap(row => row.metadata.survey_anchor ?? []))
      .toEqual([[0,1.4,0],[2,1.5,0]].map(position_m => ({world_revision:1,position_m})));
    await act(async () => { await c.mapping.finish(false); });
    await press('Start mapping pass');
    expect(field().props.value).toBe('');
    expect(text()).not.toContain('2 1.4 2');
  } finally { await act(async () => { await c.mapping.finish(false); renderer.unmount(); }); }
});

test('repeated light and camera actions identify the target even with duplicate names and reordered rows', async () => {
  const {renderer,controller:c,tab,press,light,runtime,write} = await propertyFixture();
  const first = {...light,id:'north',name:'Desk',entity:'light.north'};
  const second = {...light,id:'south',name:'Desk',entity:'light.south'};
  const camera:Runtime['cameras'][number] = {id:'one', name:'Hall', state:'online',calibrated:true,
    observedAt:null,cloudEnabled:false,cloudActive:null};
  const other = [1,2,3].map(id => ({...light,id:'spare'+id,entity:'light.spare'+id}));
  const loaded = {...runtime,eventSequence:2,lights:[first,second,...other],cameras:[camera,{...camera,id:'two'}]};
  const button = (accessibilityLabel:string) => renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel});
  try {
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](loaded); });
    await tab('Lights');
    for (const item of [first,second]) for (const action of ['Force On','Force Off','Resume Auto','Classify as outside'])
      expect(button(action + ' for Desk · ' + item.entity).props.disabled).toBe(false);
    const changed = {...loaded,eventSequence:3,lights:[{...second,managed:false},first,...other]};
    jest.mocked(c.api.runtime).mockResolvedValue(changed);
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2](changed); });
    expect(button('Force On for Desk · light.south').props.disabled).toBe(true);
    expect(button('Classify as outside for Desk · light.south').props.disabled).toBe(true);
    const search = renderer.root.findByProps({accessibilityLabel:'Search lights'});
    await act(async () => { search.props.onChangeText('north'); });
    expect(renderer.root.findAllByProps({accessibilityLabel:'Classify as outside for Desk · light.south'})).toHaveLength(0);
    await press('Classify as outside for Desk · light.north');
    expect(write).toHaveBeenCalledWith('a','classification','north',expect.objectContaining({classification:'outdoor_property'}));
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...changed,eventSequence:4,
      lights:[{...first,classification:'outdoor_property'},second,...other]}); });
    expect(button('Classify as indoor for Desk · light.north').props.disabled).toBe(false);
    expect(renderer.root.findByProps({accessibilityLabel:'Allow inferred outdoor occupancy for Desk · light.north'}).props.disabled).toBe(false);
    await tab('Cameras');
    for (const id of ['one','two']) expect(button('Enable cloud inference for Hall · '+id).props.disabled).toBe(false);
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...loaded,eventSequence:5,
      cameras:[{...camera,id:'two',cloudEnabled:true},camera]}); });
    await press('Disable cloud inference for Hall · two');
    expect(write).toHaveBeenLastCalledWith('a','cloud','two',expect.objectContaining({enabled:false}));
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('Map keeps survey coordinates through lost tracking and prevents unusable marks', async () => {
  const f = nativeFixture();
  const {controller:c,renderer,press,text} = await settingsFixture(undefined,f.native);
  const home:Home = {id:'survey',name:'Studio',role:'owner',lifecycle:'shadow',edgeOnline:true};
  const runtime: Runtime = {homeId:'survey',lifecycle:'shadow',eventSequence:2,configRevision:3,worldRevision:1,
    lights:[],cameras:[],sections:[],edge:{online:false,state:'offline',observedAt:null}};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([home]);
  jest.spyOn(c.api,'runtime').mockResolvedValue(runtime);
  jest.spyOn(c.mapping,'checkCapabilities').mockResolvedValue();
  jest.spyOn(c.mapping,'access').mockResolvedValue({origin:'https://edge.test',token:'test'});
  const dialog = jest.spyOn(Alert,'alert').mockImplementation(() => {});
  try {
    await act(async () => { await c.login('user','password'); await c.select(home); });
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'Map',accessibilityRole:'tab'}).props.onPress(); });
    await press('Pause uploads');
    await press('Start mapping pass');
    const frame = async (sequence:number,tracked:boolean) => act(async () => {
      f.emit({type:'frame',capture_id:c.mapping.active,sequence,frame_id:'f'+sequence,timestamp_ns:sequence+1,
        rgb_bytes:'AQID',depth_bytes:'',metadata:{metric_depth:false,pose_confidence:tracked ? 1 : 0,
          pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,sequence,0,0,1]}});
      await flush();
    });
    const coordinates = () => renderer.root.findByProps({accessibilityLabel:'Camera X Y Z in metres'});
    const enter = async (input:string) => act(async () => { coordinates().props.onChangeText(input); });
    const disabled = (letter:string) => renderer.root.findByProps({
      accessibilityRole:'button',accessibilityLabel:'Mark position '+letter,
    }).props.disabled;
    await frame(0,true);
    await enter('bad input');
    expect(disabled('A')).toBe(true);
    expect(text()).toContain('Enter three numbers');
    await enter('2 1 1');
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,worldRevision:2,eventSequence:3}); });
    expect(coordinates().props.value).toBe('');
    await enter('0 1.4 0');
    await press('Mark position A');
    expect(coordinates().props.editable).toBe(false);
    await frame(1,false);
    expect(coordinates().props.value).toBe('0 1.4 0');
    expect(disabled('A')).toBe(true);
    await frame(2,true);
    await press('Mark position A');
    await frame(3,true);
    expect(coordinates().props.value).toBe('');
    await enter('0 3.4 .999');
    expect(disabled('B')).toBe(true);
    expect(text()).toContain('B must be at least 1 m');
    await enter('0, 1.4, 1');
    await press('Mark position B');
    await frame(4,true);
    await enter('-.499 1.4 2');
    expect(disabled('C')).toBe(true);
    expect(text()).toContain('C must be at least 0.5 m');
    await enter('−.5 1.4 2');
    await press('Mark position C');
    await frame(5,true);
    expect(c.mapping.surveyCount).toBe(3);
    expect(c.mapping.spool.passes[0]?.frames.flatMap(frame => frame.metadata.survey_anchor ?? []))
      .toEqual([[0,1.4,0],[0,1.4,1],[-0.5,1.4,2]].map(position_m => ({world_revision:2,position_m})));
    await act(async () => { jest.mocked(watch).mock.lastCall?.[2]({...runtime,worldRevision:3,eventSequence:4}); });
    expect(text()).toContain('Start a new pass');
    await press('Finish this pass');
    expect(dialog.mock.lastCall?.[0]).toContain('survey');
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(c.mapping.active).not.toBeNull();
  } finally {
    dialog.mockRestore();
    await act(async () => { await c.mapping.finish(false); renderer.unmount(); });
  }
});

test('Map explains each rejected upload and retries only the chosen recording', async () => {
  const f = nativeFixture();
  const {controller:c,renderer,press,text} = await settingsFixture(undefined,f.native);
  const home:Home = {id:'first',name:'Main house',role:'manager',lifecycle:'shadow',edgeOnline:true};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([home]);
  jest.spyOn(c.api,'runtime').mockRejectedValue(new Error('No runtime snapshot'));
  jest.spyOn(c.mapping,'checkCapabilities').mockResolvedValue();
  jest.spyOn(c.mapping,'access').mockResolvedValue({origin:'https://edge.test',token:'test'});
  const failure = (status:number,code:string) => ({status, body:encode(utf8(JSON.stringify({error:{code,message:'private details'}})))});
  const request = jest.spyOn(platform,'invoke').mockResolvedValueOnce(failure(410,'capture_expired'))
    .mockResolvedValueOnce(failure(400,'capture_cancelled')).mockResolvedValue(failure(503,'unknown'));
  try {
    await act(async () => { await c.login('user','password'); await c.select(home); });
    const {spool} = c.mapping;
    const first = await spool.start(home.id), second = await spool.start(home.id);
    for (const pass of [first,second]) {
      await spool.append(pass.capture_id,'frame',0,Uint8Array.of(7),{});
      await spool.finish(pass.capture_id);
    }
    await act(async () => {
      renderer.root.findByProps({accessibilityLabel:'Map',accessibilityRole:'tab'}).props.onPress();
    });
    await press('Retry upload');
    expect(text()).toContain('Frames acknowledged · 0 of 1 · 1 pending');
    expect(text()).toContain('This pass expired on the controller.');
    expect(text()).toContain('This pass was cancelled on the controller.');
    expect(text()).not.toContain('private details');
    expect(text().indexOf('This pass expired')).toBeLessThan(text().indexOf(second.capture_id));
    expect(text().indexOf('This pass was cancelled')).toBeGreaterThan(text().indexOf(second.capture_id));
    request.mockClear();
    const target = 'Retry upload for pass ' + second.capture_id;
    await press(target);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.lastCall?.[1]?.url).toContain('/' + second.capture_id + '/start');
    expect(text()).toContain('This pass expired on the controller.');
    expect(text()).not.toContain('This pass was cancelled');
    expect(text()).toContain('temporarily unavailable');
    await press('Pause uploads');
    expect(renderer.root.findByProps({accessibilityLabel:target,accessibilityRole:'button'}).props.disabled).toBe(true);
    expect(spool.pending).toBe(2);
    expect(jest.mocked(f.native.invoke).mock.calls.map(([op]) => op)).not.toContain('capture.startPass');
  } finally { request.mockRestore(); await act(async () => { renderer.unmount(); }); }
});

test('Map resumes only finished uploads until the operator chooses to finish an interrupted recording', async () => {
  const f = await savedPhone();
  const {controller:c,renderer,press,text} = await settingsFixture(undefined,f.native);
  const home:Home = {id:'first',name:'Main house',role:'owner',lifecycle:'shadow',edgeOnline:true};
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([home]);
  jest.spyOn(c.api,'runtime').mockRejectedValue(new Error('No runtime snapshot'));
  jest.spyOn(c.mapping,'checkCapabilities').mockResolvedValue();
  try {
    await act(async () => { await c.login('user','password'); await c.select(home); });
    await act(async () => { renderer.root.findByProps({accessibilityLabel:'Map',accessibilityRole:'tab'}).props.onPress(); });
    expect(text()).toContain('Interrupted recording');
    await press('Pause uploads');
    expect(text()).toContain('Resume uploads');
    expect(text()).not.toContain('Retry upload');
    expect(renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel:'Finish and upload'}).props.disabled).toBe(true);
    await press('Resume uploads');
    expect(text()).toContain('Interrupted recording');
    expect(text()).toContain('Retry upload');
    await press('Finish and upload');
    expect(text()).not.toContain('Interrupted recording');
    expect(c.mapping.passes('first')).toMatchObject([{state:'finished',pending_frames:1}]);
    expect(c.mapping.savedPasses).toHaveLength(2);
    expect(jest.mocked(f.native.invoke).mock.calls.map(([op]) => op)).not.toContain('capture.startPass');
  } finally { await act(async () => { renderer.unmount(); }); }
});

test('store updates offer only a matching listing, after mapping activity ends', async () => {
  const {controller:c,renderer,press,text} = await settingsFixture();
  const ios = 'https://apps.apple.com/app/id123456782';
  const android = 'https://play.google.com/store/apps/details?id=dev.lumensight.mobile';
  const stable = {ios:DISTRIBUTION.ios.stable, android:DISTRIBUTION.android.stable};
  DISTRIBUTION.ios.stable = ios;
  DISTRIBUTION.android.stable = android;
  let published = false;
  const request = jest.spyOn(platform,'invoke').mockImplementation(async () => ({
    status:200,body:encode(utf8(JSON.stringify({
      draft:false, prerelease:false, target_commitish:'a'.repeat(40), tag_name:'v1.0.0',
      body:formatMarker + (published ? '\n<!-- lumensight-stores ' + JSON.stringify({version:'1.0.0',ios,android}) + ' -->' : ''),
      assets:[{name:'LumenSight-Mobile-1.0.0-source.tar.gz',state:'uploaded',size:100,digest:'sha256:' + 'e'.repeat(64)}],
    }))),
  }));
  const open = jest.spyOn(Linking,'openURL').mockClear().mockResolvedValue(undefined);
  try {
    await press('Settings');
    await press('Check for updates');
    expect(text()).toMatch(/No verified .* store listing/);
    expect(text()).not.toMatch(/Download phone source|Open App Store|Open Google Play|Download Android installer/);
    expect(renderer.root.findAllByProps({accessibilityRole:'button',accessibilityLabel:'GitHub Releases'})).toHaveLength(0);
    published = true;
    const busy = jest.spyOn(c.mapping,'uploadInProgress','get').mockReturnValue(true);
    await press('Done · Close settings');
    await press('Settings');
    await press('Check for updates');
    const label = text().includes('Open App Store') ? 'Open App Store' : 'Open Google Play';
    expect(renderer.root.findByProps({accessibilityRole:'button',accessibilityLabel:label}).props.disabled).toBe(true);
    expect(open).not.toHaveBeenCalled();
    busy.mockRestore();
    await press('Done · Close settings');
    await press('Settings');
    await press(label);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(label === 'Open App Store' ? ios : android);
    expect(text()).not.toMatch(/Download phone source|Download Android installer/);
  } finally {
    DISTRIBUTION.ios.stable = stable.ios;
    DISTRIBUTION.android.stable = stable.android;
    request.mockRestore();
    open.mockRestore();
    await act(async () => { renderer.unmount(); });
  }
});

test('a restored property without a runtime snapshot offers a safe retry and keeps the selected home', async () => {
  const {controller:c,renderer,press,text,saved} = await settingsFixture();
  const home: Home = {id:'home',name:'Cedar House',role:'owner',lifecycle:'shadow',edgeOnline:true};
  saved.set('lumen_selected_home_id',home.id);
  saved.set('lumen_session_endpoint',c.api.origin);
  saved.set('lumen_access_token','test-token');
  jest.spyOn(c.api,'homes').mockResolvedValue([home]);
  jest.spyOn(c.mapping,'select').mockResolvedValue();
  jest.spyOn(c.api,'runtime').mockRejectedValueOnce(new Error('private network details')).mockResolvedValue({
    homeId:home.id, lifecycle:'shadow', eventSequence:2, worldRevision:3, configRevision:5,
    edge:{state:'offline',online:false,observedAt:null}, lights:[], cameras:[], sections:[],
  });
  try {
    await act(async () => { await c.initialize(); });
    expect(c.getSnapshot().home?.id).toBe(home.id);
    expect(text()).toContain('Retry connection');
    expect(text()).not.toMatch(/private network|Sign in/);
    await press('Retry connection');
    expect(text()).toContain('Cedar House');
    expect(text()).toContain('Property overview');
    expect(c.getSnapshot().runtime?.homeId).toBe(home.id);
    expect(c.api.runtime).toHaveBeenCalledTimes(2);
  } finally { await act(async () => { renderer.unmount(); }); }
});
