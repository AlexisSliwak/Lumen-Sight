import "package:flutter/material.dart";

import "src/api_client.dart";
import "src/app.dart";
import "src/capture_platform.dart";
import "src/capture_transport.dart";
import "src/edge_pairing.dart";
import "src/secure_store.dart";

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  const endpoint = String.fromEnvironment(
    "LUMEN_API_ENDPOINT",
    defaultValue: "https://api.lumensight.invalid",
  );
  final credentials = PlatformSecureCredentialStore();
  runApp(
    LumenApp(
      api: HttpLumenApiClient(
        endpoint: Uri.parse(endpoint),
        credentials: credentials,
      ),
      credentials: credentials,
      capturePlatform: MethodChannelCapturePlatform(),
      captureTransport: HttpCaptureTransport(
        credentials: credentials,
      ),
      edgePairing: Ed25519LocalEdgePairingClient(credentials: credentials),
    ),
  );
}
