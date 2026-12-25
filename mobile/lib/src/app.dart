import "dart:async";
import "dart:math" as math;

import "package:flutter/services.dart";
import "package:material_ui/material_ui.dart";

import "account.dart";
import "api_client.dart";
import "app_settings.dart";
import "mobile_releases.dart";
import "app_controller.dart";
import "capture_platform.dart";
import "capture_spool.dart";
import "capture_transport.dart";
import "edge_pairing.dart";
import "mapping_controller.dart";
import "models.dart";
import "payload_cipher.dart";
import "secure_store.dart";

part "design.dart";
part "settings_view.dart";
part "account_view.dart";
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
    this.releases,
    this.actions,
    super.key,
  });

  final LumenApiClient api;
  final SecureCredentialStore credentials;
  final CapturePlatform capturePlatform;
  final CaptureTransport? captureTransport;
  final LocalEdgePairingClient? edgePairing;
  final PayloadCipher? payloadCipher;
  final ReleaseSource? releases;
  final PhoneActions? actions;

  @override
  State<LumenApp> createState() => _LumenAppState();
}

class _LumenAppState extends State<LumenApp> with WidgetsBindingObserver {
  late final AppSettings settings;
  late final AppController controller;
  late final MappingController mapping;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    settings = AppSettings(widget.credentials,
        widget.releases ?? StoreReleases(), widget.actions ?? PhoneActions());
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
    controller.addListener(_selectionChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      unawaited(settings.load());
      unawaited(controller.initialize());
    });
  }

  void _selectionChanged() => mapping.checkSelection(controller.selectedHome);

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    settings.foreground(state == AppLifecycleState.resumed);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    settings.dispose();
    controller.removeListener(_selectionChanged);
    controller.dispose();
    mapping.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
        debugShowCheckedModeBanner: false,
        title: "LumenSight",
        theme: _theme(),
        builder: (context, child) => _Scope(
            settings: settings,
            controller: controller,
            mapping: mapping,
            child: child!),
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
    final settings = _Scope.of(context).settings;
    if (!settings.loaded) return const _LoadingScreen();
    if (settings.needsChoice) return _Consent(settings);
    final page = switch (controller.state) {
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
    return Column(children: [
      if (settings.notice case final release?)
        if (MediaQuery.viewInsetsOf(context).bottom == 0 &&
            MediaQuery.sizeOf(context).height > 310)
          _ReleaseNotice(release),
      Expanded(key: const Key("current-page"), child: page),
    ]);
  }
}
