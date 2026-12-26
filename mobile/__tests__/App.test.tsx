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
import { ActivityIndicator, Alert, AppState, Dimensions, Linking, Share, Switch, Text, TextInput, StatusBar } from "react-native";
import { checkInterval, defaults, exportPreferences } from "../../shared/preferences";
import { formatMarker, incompatibleBuild, runningNotes } from "../../shared/releases";
import type { AccountOverview } from "../../shared/account";
import { ApiError } from "../src/api";
import { watch } from "../src/live";
import { mobileVersion } from "../src/preferences";
import { encode, platform, utf8 } from "../src/platform";
import type { Runtime, Home } from "../src/models";
import { Application } from "../src/App";
import { Controller } from "../src/controller";
import { deferred, nativeFixture } from "./helpers";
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
    expect(
      renderer?.root.findByProps({
        accessibilityLabel: "Allow inferred outdoor occupancy for Outside",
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
      .findByProps({ accessibilityRole: "tab", accessibilityLabel: "cameras" })
      .props.onPress();
  });
  const cameraText = renderer?.root
    .findAllByType(Text)
    .map((node) => node.props.children)
    .flat()
    .join(" ");
  expect(cameraText).toContain("1970-01-01T00:00:01.234Z");
  expect(cameraText).toContain("Not observed");
  await act(async () => {
    renderer?.root
      .findByProps({
        accessibilityRole: "button",
        accessibilityLabel: "Enable cloud inference",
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
  await open("cameras");
  expect(text()).toContain("Cloud permission enabled · Processing unconfirmed");
  expect(text()).toContain("Last frame Not observed");
  expect(text()).toContain("Last health report " + new Date(now).toISOString());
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
  expect(c.mapping.passes(home.id)).toMatchObject([{pending_frames:1, state:"finished"}]);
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
    renderer?.root.findByProps({accessibilityRole:"tab",accessibilityLabel:"lights"}).props.onPress();
  });
  const back = renderer?.root.findByProps({accessibilityRole:"button",accessibilityLabel:"Mapping pass active · Return to Map"});
  expect(back?.props.disabled).toBe(false);
  await act(async () => { back?.props.onPress(); });
  expect(button()?.props.disabled).toBe(false);
  await act(async () => { await c.capture("cancel"); await start; });
  expect(c.mapping.active).toBeNull();
  expect(c.mapping.passes("a")).toEqual([]);
  expect(button()?.props.disabled).toBe(true);
  await act(async () => { renderer?.unmount(); });
});

async function settingsFixture(saved = new Map<string, string>()) {
  const controller = new Controller({
    async invoke(op, args = {}) {
      if (op === 'credentials.read') return saved.get(String(args.key)) ?? null;
      if (op === 'credentials.write') saved.set(String(args.key), String(args.value));
      if (op === 'credentials.delete') saved.delete(String(args.key));
      return null;
    },
    subscribe: () => () => undefined,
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

test('manual light control requires a matching fixture and a deliberate confirmation', async () => {
  const {press, renderer, write, runtime, light, text} = await propertyFixture();
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    await press('Force On');
    expect(write).not.toHaveBeenCalled();
    expect(dialog.mock.lastCall?.slice(0, 2).join(' ')).toMatch(/Desk lamp/);
    expect(dialog.mock.lastCall?.slice(0, 2).join(' ')).toMatch(/Force On/);
    await act(async () => { dialog.mock.lastCall?.[2]?.[0]?.onPress?.(); });
    expect(write).not.toHaveBeenCalled();
    await press('Force On');
    await act(async () => {
      jest.mocked(watch).mock.lastCall?.[2]({...runtime, lights: [{...light, entity: 'light.replaced'}]});
      dialog.mock.lastCall?.[2]?.[1]?.onPress?.();
    });
    expect(write).not.toHaveBeenCalled();
    expect(text()).toContain('confirm again');
    await press('Force On');
    await act(async () => { dialog.mock.lastCall?.[2]?.[1]?.onPress?.(); });
    expect(write).toHaveBeenCalledWith('a', 'mode', 'lamp', {mode: 'forced_on', expected_config_revision: 7});
    expect(text()).toMatch(/accepted/);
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
    for (const invalid of ['', '1.1', '10001', '-1']) {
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
    expect(write).toHaveBeenCalledWith('a', 'occupancy', 'room', {count: 8});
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
    expect(dialog.mock.calls[0]?.[1]).toMatch(/GitHub checks on/);
    expect(saved.get('lumen_preferences_v1')).toBe(imported);
    dialog.mockImplementationOnce((_title, _message, buttons) => buttons?.[0]?.onPress?.());
    await press('Restore default preferences');
    expect(saved.get('lumen_preferences_v1')).toBe(imported);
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
    expect(remove).not.toHaveBeenCalled();
  } finally {
    await act(async () => { renderer.unmount(); });
    jest.restoreAllMocks();
  }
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
  jest.spyOn(c.api, 'acceptInvitation').mockResolvedValue();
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
    for (const visible of ['People','Map']) {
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
  const send = jest.spyOn(c.api, 'inviteOwner').mockImplementation(async (_id, _email, action) => {
    if (!action?.current()) throw new Error('Inactive invitation');
    action.delivered = delivered;
    return 'one-time-code';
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
