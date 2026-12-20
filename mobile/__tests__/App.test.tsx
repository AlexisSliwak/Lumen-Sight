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
import { Alert, AppState, Linking, Share, Switch, Text, TextInput, StatusBar } from "react-native";
import { checkInterval, defaults, exportPreferences } from "../../shared/preferences";
import type { AccountOverview } from "../../shared/account";
import { mobileVersion } from "../src/preferences";
import { encode, platform, utf8 } from "../src/platform";
import type { Runtime, Home } from "../src/models";
import { Application } from "../src/App";
import { Controller } from "../src/controller";
import { deferred, nativeFixture } from "./helpers";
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
        accessibilityLabel: "occupancy",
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
      .findByProps({ accessibilityRole: "tab", accessibilityLabel: "mapping" })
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
    renderer?.root.findByProps({ accessibilityRole: "tab", accessibilityLabel: "mapping" }).props.onPress();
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
  await act(async () => {
    fields()[0]?.props.onChangeText("https://home.test/lighting/");
    fields()[1]?.props.onChangeText("user");
    fields()[2]?.props.onChangeText("old");
  });
  expect(button("Sign in")?.props.disabled).toBe(true);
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
  await open("occupancy");
  expect(text()).toContain("3 people · 1 uncertain");
  expect(text()).toContain("Coverage partial (uncertain)");
  expect(text()).toContain("Inferred occupancy disabled");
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
    renderer?.root.findByProps({accessibilityRole:"tab",accessibilityLabel:"mapping"}).props.onPress();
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
  await act(async () => { await c.capture("cancel"); await start; });
  expect(c.mapping.active).toBeNull();
  expect(c.mapping.passes("a")).toEqual([]);
  expect(button()?.props.disabled).toBe(true);
  await act(async () => { renderer?.unmount(); });
});

async function settingsFixture() {
  const saved = new Map<string, string>();
  const controller = new Controller({
    async invoke(op, args = {}) {
      if (op === 'credentials.read') return saved.get(String(args.key)) ?? null;
      if (op === 'credentials.write') saved.set(String(args.key), String(args.value));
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
    expect(text()).toContain('Download phone source');
    expect(text()).toContain('1.0.1');
    expect(request).toHaveBeenCalledTimes(3);
    expect(text()).not.toContain('COORDINATOR');
    await press('Close update');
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
    await press('Close settings');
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
