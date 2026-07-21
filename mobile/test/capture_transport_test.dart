import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/capture_transport.dart";
import "package:light_engine_capture/src/secure_store.dart";

void main() {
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
