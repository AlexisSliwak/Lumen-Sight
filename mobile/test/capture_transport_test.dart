import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/capture_spool.dart";
import "package:light_engine_capture/src/capture_transport.dart";
import "package:light_engine_capture/src/secure_store.dart";

void main() {
  test("finish receipts must match the property, pass and last frame", () {
    final pass = CapturePass(
        captureId: "pass",
        homeId: "home",
        state: CapturePassState.finished,
        nextSequence: 1,
        createdAt: DateTime.utc(2026),
        pendingFrames: 0);
    const receipt = {
      "home_id": "home",
      "capture_id": "pass",
      "state": "complete"
    };
    verifyCaptureCompletion(pass, {...receipt, "final_sequence": 1});
    verifyCaptureCompletion(pass, {
      ...receipt,
      "acknowledged": [
        {"frame_sequence": 0}
      ]
    });
    for (final invalid in [
      receipt,
      {...receipt, "final_sequence": 2},
      {...receipt, "final_sequence": 1, "state": "open"},
      {...receipt, "final_sequence": 1, "capture_id": "wrong"},
      {...receipt, "final_sequence": 1, "home_id": "other"},
      {
        ...receipt,
        "acknowledged": [
          {"frame_sequence": 1}
        ]
      },
    ]) {
      expect(() => verifyCaptureCompletion(pass, invalid),
          throwsA(isA<CaptureSpoolException>()));
    }
  });

  test("mapping transport requires per-home device-secure edge access",
      () async {
    const homeId = "home-with-private-id";
    final credentials = MemorySecureCredentialStore();
    final transport = HttpCaptureTransport(credentials: credentials);

    expect(
      await transport.configurationIssue(homeId),
      contains("not paired directly"),
    );
    expect(localEdgeEndpointKey(homeId), isNot(contains(homeId)));
    expect(localEdgeTokenKey(homeId), isNot(contains(homeId)));

    await credentials.write(
      localEdgeEndpointKey(homeId),
      "http://edge.local",
    );
    await credentials.write(localEdgeTokenKey(homeId), "local-token");
    expect(
      await transport.configurationIssue(homeId),
      contains("not HTTPS"),
    );

    await credentials.write(
      localEdgeEndpointKey(homeId),
      "https://edge.local",
    );
    expect(await transport.configurationIssue(homeId), isNull);
  });
}
