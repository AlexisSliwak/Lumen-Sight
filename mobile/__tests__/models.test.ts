jest.mock("../specs/NativeLumenPlatform", () => ({
  __esModule: true,
  default: {},
}));
import { parseHome, parseRuntime } from "../src/models";
import { runtimeWire } from "./helpers";
test("empty managed home contains no fabricated fixtures or cameras", () => {
  expect(parseRuntime(runtimeWire())).toMatchObject({
    cameras: [],
    lights: [],
    sections: [],
  });
});
test.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "3", null])(
  "rejects unsafe event counter %p",
  (value) =>
    expect(() =>
      parseRuntime(runtimeWire({ event_sequence: value })),
    ).toThrow(),
);
test("unknown roles and lifecycles fail closed", () => {
  expect(() =>
    parseHome({ id: "home", name: "Home", role: "admin", lifecycle: "shadow" }),
  ).toThrow();
  expect(() => parseRuntime(runtimeWire({ lifecycle: "unknown" }))).toThrow();
});
test("keeps unavailable reported state separate from desired demand", () => {
  const value = parseRuntime(
    runtimeWire({
      lights: [
        {
          light_id: "light",
          name: "Lamp",
          reported: "unavailable",
          desired_on: true,
          connected: false,
          mode: "auto",
          outside: false,
          inferred_occupancy_eligible: false,
          zone_ids: [],
        },
      ],
    }),
  );
  expect(value.lights[0]).toMatchObject({
    reported: "unavailable",
    desiredOn: true,
    connected: false,
  });
});
test("unknown camera state fails validation", () => {
  expect(() =>
    parseRuntime(
      runtimeWire({
        cameras: [
          {
            camera_id: "cam",
            name: "Cam",
            state: "pretend-online",
            calibrated: false,
            cloud_inference_enabled: false,
          },
        ],
      }),
    ),
  ).toThrow();
});
test("controller identity survives both runtime spellings without inventing a paired writer", () => {
  const edge = {online:true, state:"online"};
  const parsed = (value:object) => parseRuntime(runtimeWire({edge:{...edge,...value}})).edge;
  expect(parsed({id:"first"})).toMatchObject({id:"first"});
  expect(parsed({edge_id:"second"})).toMatchObject({id:"second"});
  for (const id of [undefined, null, ""]) expect(parsed({id})).not.toHaveProperty("id");
  expect(() => parsed({id:42})).toThrow();
});
test("REST retains only recognized camera health codes while the issue is reported", () => {
  const camera = {id:"a", name:"Door",state:"degraded",calibrated:false,cloud_inference_enabled:true};
  const issue = (health_issue:unknown, state = camera.state) =>
    parseRuntime(runtimeWire({cameras:[{...camera, state, health_issue}]})).cameras[0]?.healthIssue;
  expect(issue("inference_failed")).toBe("inference_failed");
  expect(issue("cloud_failed", "online")).toBeUndefined();
  for (const value of [undefined, null, {}, ["cloud_failed"], "constructor", "rtsp://private.invalid", "unknown_code"])
    expect(issue(value)).toBeUndefined();
});
test("observation timestamps survive parsing while absent telemetry stays unknown", () => {
  expect(parseRuntime(runtimeWire()).edge.observedAt).toBeNull();
  expect(
    parseRuntime(
      runtimeWire({
        edge: { online: false, state: "offline", observed_at_unix_ms: 1234 },
      }),
    ).edge.observedAt,
  ).toBe(1234);
  expect(() =>
    parseRuntime(
      runtimeWire({
        edge: { online: true, state: "online", last_seen: "bad-date" },
      }),
    ),
  ).toThrow("observation");
});

test("HTTP camera last_frame_at matches the control-plane contract", () => {
  const date = "2026-09-13T10:00:00.000Z";
  const runtime = parseRuntime(
    runtimeWire({
      cameras: [
        {
          id: "cam",
          name: "Camera",
          state: "online",
          calibrated: true,
          cloud_inference_enabled: false,
          last_frame_at: date,
        },
      ],
    }),
  );
  expect(runtime.cameras[0]?.observedAt).toBe(Date.parse(date));
});
test("rejects observation times outside the JavaScript date range", () => {
  expect(() =>
    parseRuntime(
      runtimeWire({
        edge: {
          online: true,
          state: "online",
          observed_at_unix_ms: Number.MAX_SAFE_INTEGER,
        },
      }),
    ),
  ).toThrow("observation");
});

test("REST preserves last applied mode, precise occupancy, camera telemetry and permission independently", () => {
  const snapshot = parseRuntime(runtimeWire({
    lifecycle:"shadow",applied_lifecycle:"active",applied_config_revision:1,
    lifecycle_status:"rejected",lifecycle_error:"edge_activation_rejected",
    cameras:[{id:"camera",name:"Patio",state:"degraded",calibrated:true,
      cloud_inference_enabled:false,cloud_inference_active:true,
      last_health_at:24000,last_frame_at:1234,eye_calibrated:false,
      calibration_status:"queued"}],
    occupancy:[{section_id:"porch",name:"Porch",count:3,uncertain_count:1,confidence:"uncertain",
      coverage_uncertain:false,coverage:"partial",inferred_occupancy_enabled:false}],
  }));
  expect(snapshot).toMatchObject({lifecycle:"shadow",applied:"active",appliedRevision:1,
    lifecycleStatus:"rejected",lifecycleError:"edge_activation_rejected",
    cameras:[{healthAt:24000,observedAt:1234,cloudEnabled:false,cloudActive:true,
      eyeCalibrated:false,calibration:"queued"}],
    sections:[{count:3,uncertainCount:1,uncertain:true,coverageUncertain:false,
      coverage:"partial",inferred:false}]});
});

test("older or missing telemetry does not invent negative cloud processing or all-uncertain counts", () => {
  const snapshot = parseRuntime(runtimeWire({
    cameras:[{id:"cam",name:"Door",state:"online",calibrated:false,cloud_inference_enabled:true,last_health_at:1234}],
    occupancy:[{section_id:"a",name:"A",count:5,confidence:"uncertain"}],
  }));
  expect(snapshot.applied).toBeUndefined();
  expect(snapshot.cameras[0]).toMatchObject({cloudActive:null,observedAt:null,healthAt:1234});
  expect(snapshot.sections[0]?.uncertainCount).toBeUndefined();
  expect(snapshot.sections[0]?.coverageUncertain).toBeUndefined();
  expect(snapshot.sections[0]?.coverage).toBeUndefined();
});

test.each(["cameras","lights","occupancy","zones"])("REST rejects %s crossing property boundaries", field => {
  expect(() => parseRuntime(runtimeWire({[field]:[{home_id:"other"}]}))).toThrow("another property");
});

test("fixture zone readings follow explicit IDs, including absent readings and similarly named zones", () => {
  const fixture = {id:"desk", name:"Desk lamp", mode:"auto", connected:true, desired_on:true,
    reported:"off", inferred_occupancy_eligible:false};
  const runtime = parseRuntime(runtimeWire({
    lights:[{...fixture, zone_ids:["second","first","waiting"]}, {...fixture,id:"other",zone_names:["first"]}],
    zones:[
      {id:"first",name:"Desk",transition:"turning_on",reasons:["direct_visibility"]},
      {id:"second",name:"Desk",transition:"pending_off",reasons:["blind_occupancy"]},
    ],
  }));
  expect(runtime.lights[0]?.zones).toEqual([
    {id:"second",name:"Desk",transition:"pending_off",reasons:["blind_occupancy"]},
    {id:"first",name:"Desk",transition:"turning_on",reasons:["direct_visibility"]},
    {id:"waiting",name:"waiting"},
  ]);
  expect(runtime.lights[1]?.zones).toEqual([{name:"first"}]);
});

test("ambiguous or invalid zone reports cannot turn into a demand claim", () => {
  const zone = {id:"work",transition:"on",reasons:["direct_visibility"]};
  for (const zones of [[zone,zone], [{...zone,transition:"invalid"}], [{...zone,reasons:[false]}]])
    expect(() => parseRuntime(runtimeWire({zones}))).toThrow();
});
test.each([{uncertain_count:4},{uncertain_count:-1},{coverage:"unknown"},{coverage_uncertain:1}])(
  "rejects inconsistent occupancy telemetry %p", fields => {
    expect(() => parseRuntime(runtimeWire({
      occupancy:[{section_id:"entry",name:"Entry",count:3,...fields}],
    }))).toThrow();
  },
);
