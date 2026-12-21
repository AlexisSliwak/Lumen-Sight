import "dart:async";
import "dart:math" as math;

import "package:flutter/services.dart";
import "package:material_ui/material_ui.dart";

import "api_client.dart";
import "app_controller.dart";
import "capture_platform.dart";
import "capture_transport.dart";
import "edge_pairing.dart";
import "mapping_controller.dart";
import "models.dart";
import "payload_cipher.dart";
import "secure_store.dart";

part "design.dart";
part "onboarding.dart";
part "home.dart";
part "devices.dart";
part "mapping_view.dart";

class LumenApp extends StatefulWidget {
  const LumenApp({
    required this.api,
    required this.credentials,
    required this.capturePlatform,
    this.captureTransport,
    this.edgePairing,
    this.payloadCipher,
    super.key,
  });

  final LumenApiClient api;
  final SecureCredentialStore credentials;
  final CapturePlatform capturePlatform;
  final CaptureTransport? captureTransport;
  final LocalEdgePairingClient? edgePairing;
  final PayloadCipher? payloadCipher;

  @override
  State<LumenApp> createState() => _LumenAppState();
}

class _LumenAppState extends State<LumenApp> {
  late final AppController controller;
  late final MappingController mapping;

  @override
  void initState() {
    super.initState();
    controller = AppController(
      api: widget.api,
      credentials: widget.credentials,
    );
    mapping = MappingController(
      platform: widget.capturePlatform,
      cipher: widget.payloadCipher ?? PlatformPayloadCipher(),
      transport: widget.captureTransport,
      edgePairing: widget.edgePairing,
    );
    WidgetsBinding.instance.addPostFrameCallback((_) {
      unawaited(controller.initialize());
    });
  }

  @override
  void dispose() {
    controller.dispose();
    mapping.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
        debugShowCheckedModeBanner: false,
        title: "LumenSight",
        theme: _theme(),
        home: AnimatedBuilder(
          animation: controller,
          builder: (context, _) => _AppRouter(
            controller: controller,
            mapping: mapping,
          ),
        ),
      );
}

class _AppRouter extends StatelessWidget {
  const _AppRouter({required this.controller, required this.mapping});
  final AppController controller;
  final MappingController mapping;

  @override
  Widget build(BuildContext context) {
    return switch (controller.state) {
      AppSessionState.loading => const _LoadingScreen(),
      AppSessionState.signedOut => _LoginScreen(controller: controller),
      AppSessionState.totpRequired => _TotpScreen(controller: controller),
      AppSessionState.ready when controller.selectedHome == null =>
        _HomesScreen(controller: controller),
      AppSessionState.ready => _HomeShell(
          controller: controller,
          mapping: mapping,
        ),
    };
  }
}
