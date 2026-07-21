import "dart:async";

import "package:flutter/material.dart";

import "api_client.dart";
import "app_controller.dart";
import "capture_platform.dart";
import "capture_transport.dart";
import "edge_pairing.dart";
import "mapping_controller.dart";
import "models.dart";
import "payload_cipher.dart";
import "secure_store.dart";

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
        theme: ThemeData(
          brightness: Brightness.dark,
          colorScheme: ColorScheme.fromSeed(
            seedColor: const Color(0xff63d8ff),
            brightness: Brightness.dark,
          ),
          scaffoldBackgroundColor: const Color(0xff09101b),
          cardTheme: const CardThemeData(
            color: Color(0xff121d2d),
            margin: EdgeInsets.symmetric(horizontal: 16, vertical: 6),
          ),
          inputDecorationTheme: const InputDecorationTheme(
            border: OutlineInputBorder(),
          ),
        ),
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

class _LoadingScreen extends StatelessWidget {
  const _LoadingScreen();

  @override
  Widget build(BuildContext context) => const Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              CircularProgressIndicator(),
              SizedBox(height: 18),
              Text("Connecting securely…"),
            ],
          ),
        ),
      );
}

class _Brand extends StatelessWidget {
  const _Brand({this.subtitle = "PROPERTY CONTROL"});
  final String subtitle;

  @override
  Widget build(BuildContext context) => Column(
        children: [
          Container(
            width: 58,
            height: 58,
            decoration: BoxDecoration(
              color: const Color(0xff63d8ff),
              borderRadius: BorderRadius.circular(17),
            ),
            child: const Icon(
              Icons.view_in_ar,
              color: Color(0xff07111e),
              size: 34,
            ),
          ),
          const SizedBox(height: 14),
          const Text(
            "LUMENSIGHT",
            style: TextStyle(
              fontWeight: FontWeight.w900,
              fontSize: 22,
              letterSpacing: 1.8,
            ),
          ),
          Text(
            subtitle,
            style: const TextStyle(
              color: Color(0xff8297ab),
              fontSize: 10,
              letterSpacing: 1.5,
            ),
          ),
        ],
      );
}

class _LoginScreen extends StatefulWidget {
  const _LoginScreen({required this.controller});
  final AppController controller;

  @override
  State<_LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<_LoginScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        body: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(24),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 420),
                child: Column(
                  children: [
                    const _Brand(subtitle: "SECURE PROPERTY CONTROL"),
                    const SizedBox(height: 32),
                    TextField(
                      key: const Key("email"),
                      controller: _email,
                      keyboardType: TextInputType.emailAddress,
                      autocorrect: false,
                      autofillHints: const [AutofillHints.email],
                      decoration: const InputDecoration(labelText: "Email"),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      key: const Key("password"),
                      controller: _password,
                      obscureText: true,
                      autofillHints: const [AutofillHints.password],
                      onSubmitted: (_) => _submit(),
                      decoration: const InputDecoration(labelText: "Password"),
                    ),
                    if (widget.controller.error != null)
                      _InlineError(widget.controller.error!),
                    const SizedBox(height: 18),
                    SizedBox(
                      width: double.infinity,
                      height: 52,
                      child: FilledButton(
                        key: const Key("sign-in"),
                        onPressed: widget.controller.busy ? null : _submit,
                        child: Text(
                          widget.controller.busy ? "SIGNING IN…" : "SIGN IN",
                        ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    const Text(
                      "Credentials are stored only in the device Keychain or "
                      "Android Keystore.",
                      textAlign: TextAlign.center,
                      style: TextStyle(color: Color(0xff8297ab), fontSize: 12),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );

  void _submit() {
    if (_email.text.trim().isEmpty || _password.text.isEmpty) return;
    widget.controller.login(_email.text, _password.text);
  }
}

class _TotpScreen extends StatefulWidget {
  const _TotpScreen({required this.controller});
  final AppController controller;

  @override
  State<_TotpScreen> createState() => _TotpScreenState();
}

class _TotpScreenState extends State<_TotpScreen> {
  final _code = TextEditingController();

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text("Two-factor verification")),
        body: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Column(
                children: [
                  const Icon(Icons.phonelink_lock, size: 58),
                  const SizedBox(height: 20),
                  const Text(
                    "Enter the six-digit code from your authenticator.",
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 20),
                  TextField(
                    key: const Key("totp-code"),
                    controller: _code,
                    keyboardType: TextInputType.number,
                    maxLength: 6,
                    textAlign: TextAlign.center,
                    onSubmitted: (_) => _submit(),
                    decoration: const InputDecoration(labelText: "TOTP code"),
                  ),
                  if (widget.controller.error != null)
                    _InlineError(widget.controller.error!),
                  const SizedBox(height: 12),
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton(
                      key: const Key("verify-totp"),
                      onPressed: widget.controller.busy ? null : _submit,
                      child: const Text("VERIFY"),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );

  void _submit() {
    if (_code.text.length == 6) widget.controller.verifyTotp(_code.text);
  }
}

class _HomesScreen extends StatelessWidget {
  const _HomesScreen({required this.controller});
  final AppController controller;

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(
          title: const Text("Your properties"),
          actions: [
            IconButton(
              tooltip: "Refresh properties",
              onPressed: controller.busy ? null : controller.refreshHomes,
              icon: const Icon(Icons.refresh),
            ),
            IconButton(
              tooltip: "Sign out",
              onPressed: controller.logout,
              icon: const Icon(Icons.logout),
            ),
          ],
        ),
        body: RefreshIndicator(
          onRefresh: controller.refreshHomes,
          child: controller.homes.isEmpty
              ? ListView(
                  children: const [
                    SizedBox(height: 160),
                    Icon(Icons.home_work_outlined, size: 60),
                    SizedBox(height: 16),
                    Center(child: Text("No properties are available.")),
                    Padding(
                      padding: EdgeInsets.all(24),
                      child: Text(
                        "Create and pair a property with the LumenSight CLI, "
                        "then refresh this list.",
                        textAlign: TextAlign.center,
                      ),
                    ),
                  ],
                )
              : ListView.builder(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  itemCount: controller.homes.length,
                  itemBuilder: (context, index) {
                    final home = controller.homes[index];
                    return Card(
                      child: ListTile(
                        key: Key("home-${home.id}"),
                        leading: Icon(
                          home.edgeOnline ? Icons.home : Icons.home_outlined,
                          color: home.edgeOnline
                              ? const Color(0xff67e8ae)
                              : const Color(0xffffae5e),
                        ),
                        title: Text(home.name),
                        subtitle: Text(
                          "${_label(home.lifecycle.name)} · "
                          "${_label(home.role.name)} · "
                          "edge ${home.edgeOnline ? "online" : "offline"}",
                        ),
                        trailing: const Icon(Icons.chevron_right),
                        onTap: () => controller.selectHome(home),
                      ),
                    );
                  },
                ),
        ),
      );
}

class _HomeShell extends StatefulWidget {
  const _HomeShell({required this.controller, required this.mapping});
  final AppController controller;
  final MappingController mapping;

  @override
  State<_HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<_HomeShell> {
  var _index = 0;

  @override
  Widget build(BuildContext context) {
    final home = widget.controller.selectedHome!;
    final runtime = widget.controller.runtime;
    return Scaffold(
      appBar: AppBar(
        leading: IconButton(
          tooltip: "Switch property",
          onPressed: widget.controller.clearSelection,
          icon: const Icon(Icons.home_work_outlined),
        ),
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(home.name),
            Text(
              "${_label(home.lifecycle.name)} · ${_label(home.role.name)}",
              style: const TextStyle(fontSize: 11, color: Color(0xff8297ab)),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: "Refresh live state",
            onPressed: widget.controller.busy
                ? null
                : widget.controller.refreshRuntime,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: Column(
        children: [
          if (widget.controller.error != null)
            MaterialBanner(
              content: Text(widget.controller.error!),
              actions: [
                TextButton(
                  onPressed: widget.controller.clearError,
                  child: const Text("DISMISS"),
                ),
              ],
            ),
          if (widget.controller.busy) const LinearProgressIndicator(),
          Expanded(
            child: runtime == null
                ? const Center(child: CircularProgressIndicator())
                : IndexedStack(
                    index: _index,
                    children: [
                      _StatusView(controller: widget.controller),
                      _LightsView(controller: widget.controller),
                      _CamerasView(controller: widget.controller),
                      _OccupancyView(controller: widget.controller),
                      _MappingView(
                        home: home,
                        mapping: widget.mapping,
                      ),
                    ],
                  ),
          ),
        ],
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _index,
        onDestinationSelected: (index) {
          setState(() => _index = index);
          if (index == 4) {
            unawaited(widget.mapping.initialize());
            unawaited(widget.mapping.prepareHome(home.id));
          }
        },
        destinations: const [
          NavigationDestination(icon: Icon(Icons.dashboard), label: "Home"),
          NavigationDestination(icon: Icon(Icons.lightbulb), label: "Lights"),
          NavigationDestination(icon: Icon(Icons.videocam), label: "Cameras"),
          NavigationDestination(icon: Icon(Icons.people), label: "People"),
          NavigationDestination(icon: Icon(Icons.view_in_ar), label: "Map"),
        ],
      ),
    );
  }
}

class _StatusView extends StatelessWidget {
  const _StatusView({required this.controller});
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final runtime = controller.runtime!;
    return ListView(
      padding: const EdgeInsets.symmetric(vertical: 12),
      children: [
        if (controller.isOwner &&
            (runtime.lifecycle == HomeLifecycle.shadow ||
                runtime.lifecycle == HomeLifecycle.active))
          Card(
            child: ListTile(
              leading: Icon(
                runtime.lifecycle == HomeLifecycle.active
                    ? Icons.bolt
                    : Icons.visibility_outlined,
                color: runtime.lifecycle == HomeLifecycle.active
                    ? const Color(0xff67e8ae)
                    : const Color(0xffffae5e),
              ),
              title: Text(
                runtime.lifecycle == HomeLifecycle.active
                    ? "Automation active"
                    : "Shadow mode",
              ),
              subtitle: Text(
                runtime.lifecycle == HomeLifecycle.active
                    ? "Physical light commands are enabled."
                    : "Review readiness before enabling physical commands.",
              ),
              trailing: runtime.lifecycle == HomeLifecycle.active
                  ? OutlinedButton(
                      key: const Key("rollback-shadow"),
                      onPressed: controller.busy
                          ? null
                          : () => controller.setHomeLifecycle(
                                HomeLifecycle.shadow,
                              ),
                      child: const Text("SHADOW"),
                    )
                  : FilledButton(
                      key: const Key("activate-home"),
                      onPressed: controller.busy
                          ? null
                          : () => _confirmActivation(context),
                      child: const Text("ENABLE"),
                    ),
            ),
          ),
        Card(
          child: ListTile(
            leading: Icon(
              runtime.edge.online ? Icons.hub : Icons.portable_wifi_off,
              color: runtime.edge.online
                  ? const Color(0xff67e8ae)
                  : const Color(0xffffae5e),
            ),
            title: Text(runtime.edge.online ? "Edge online" : "Edge offline"),
            subtitle: Text(
              runtime.edge.online
                  ? "Local camera and light automation is connected."
                  : "Local automation may continue, but remote state can be stale.",
            ),
          ),
        ),
        _CountCard(
          icon: Icons.videocam,
          label: "Cameras online",
          value:
              "${runtime.cameras.where((camera) => camera.state == CameraConnectionState.online).length}"
              " / ${runtime.cameras.length}",
        ),
        _CountCard(
          icon: Icons.lightbulb,
          label: "Reported lights on",
          value:
              "${runtime.lights.where((light) => light.reported == ReportedLightState.on).length}"
              " / ${runtime.lights.length}",
        ),
        _CountCard(
          icon: Icons.people,
          label: "People counted",
          value: runtime.sections
              .fold<int>(0, (sum, section) => sum + section.count)
              .toString(),
        ),
        Padding(
          padding: const EdgeInsets.all(18),
          child: Text(
            "World r${runtime.worldRevision} · Config "
            "r${runtime.configRevision} · Event ${runtime.eventSequence}",
            textAlign: TextAlign.center,
            style: const TextStyle(color: Color(0xff8297ab), fontSize: 12),
          ),
        ),
      ],
    );
  }

  Future<void> _confirmActivation(BuildContext context) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text("Enable physical automation?"),
        content: const Text(
          "LumenSight will leave shadow mode and may send light commands. "
          "The server will still reject activation unless mapping, camera, "
          "portal, and fixture readiness checks pass.",
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text("CANCEL"),
          ),
          FilledButton(
            key: const Key("confirm-activate-home"),
            onPressed: () => Navigator.pop(context, true),
            child: const Text("ENABLE"),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      await controller.setHomeLifecycle(HomeLifecycle.active);
    }
  }
}

class _CountCard extends StatelessWidget {
  const _CountCard({
    required this.icon,
    required this.label,
    required this.value,
  });
  final IconData icon;
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => Card(
        child: ListTile(
          leading: Icon(icon),
          title: Text(label),
          trailing: Text(
            value,
            style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w800),
          ),
        ),
      );
}

enum _LightAction {
  resumeAuto,
  forceOn,
  forceOff,
  classifyIndoor,
  classifyOutdoor,
}

class _LightsView extends StatelessWidget {
  const _LightsView({required this.controller});
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final lights = controller.runtime!.lights;
    if (lights.isEmpty) {
      return const _EmptyState(
        icon: Icons.lightbulb_outline,
        title: "No managed lights",
        detail:
            "Use the CLI or editor to explicitly add Home Assistant lights.",
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.symmetric(vertical: 12),
      itemCount: lights.length,
      itemBuilder: (context, index) {
        final light = lights[index];
        final actual = _reportedLabel(light.reported);
        final actualColor = light.reported == ReportedLightState.on
            ? const Color(0xffffdf73)
            : light.reported == ReportedLightState.off
                ? const Color(0xffa5b7c8)
                : const Color(0xffffae5e);
        return Card(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 8, 14),
            child: Row(
              children: [
                Icon(
                  light.reported == ReportedLightState.on
                      ? Icons.lightbulb
                      : Icons.lightbulb_outline,
                  color: actualColor,
                  size: 30,
                ),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        light.displayName,
                        style: const TextStyle(fontWeight: FontWeight.w800),
                      ),
                      const SizedBox(height: 5),
                      Wrap(
                        spacing: 8,
                        runSpacing: 4,
                        children: [
                          _StateChip(
                            label: "Actual: $actual",
                            color: actualColor,
                          ),
                          _StateChip(
                            label: "Desired: ${light.desiredOn ? "ON" : "OFF"}",
                            color: const Color(0xff63d8ff),
                          ),
                          _StateChip(
                            label: _label(light.mode.name),
                            color: const Color(0xff8297ab),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Text(
                        "${light.classification == LightClassification.outdoorProperty ? "Outside" : "Indoor"}"
                        " · ${light.zoneNames.isEmpty ? "Unassigned" : light.zoneNames.join(", ")}"
                        " · reason ${_label(light.lastReason)}",
                        style: const TextStyle(
                          color: Color(0xffa5b7c8),
                          fontSize: 12,
                        ),
                      ),
                      if (light.observedAt != null)
                        Text(
                          "Reported ${_timeLabel(light.observedAt!)}",
                          style: const TextStyle(
                            color: Color(0xff8297ab),
                            fontSize: 11,
                          ),
                        ),
                    ],
                  ),
                ),
                if (controller.canConfigure)
                  PopupMenuButton<_LightAction>(
                    key: Key("light-actions-${light.id}"),
                    tooltip: "Control or classify ${light.displayName}",
                    onSelected: (action) => _perform(context, light, action),
                    itemBuilder: (context) => const [
                      PopupMenuItem(
                        value: _LightAction.resumeAuto,
                        child: Text("Resume Auto"),
                      ),
                      PopupMenuItem(
                        value: _LightAction.forceOn,
                        child: Text("Force On"),
                      ),
                      PopupMenuItem(
                        value: _LightAction.forceOff,
                        child: Text("Force Off"),
                      ),
                      PopupMenuDivider(),
                      PopupMenuItem(
                        value: _LightAction.classifyIndoor,
                        child: Text("Classify as indoor"),
                      ),
                      PopupMenuItem(
                        value: _LightAction.classifyOutdoor,
                        child: Text("Classify as outside"),
                      ),
                    ],
                  ),
              ],
            ),
          ),
        );
      },
    );
  }

  Future<void> _perform(
    BuildContext context,
    LightRuntimeState light,
    _LightAction action,
  ) async {
    switch (action) {
      case _LightAction.resumeAuto:
        return controller.setLightMode(light, AutomationMode.auto);
      case _LightAction.forceOn:
        return controller.setLightMode(light, AutomationMode.forcedOn);
      case _LightAction.forceOff:
        return controller.setLightMode(light, AutomationMode.forcedOff);
      case _LightAction.classifyIndoor:
        return controller.classifyLight(
          light,
          LightClassification.indoor,
          inferredOccupancyEligible: true,
        );
      case _LightAction.classifyOutdoor:
        final eligible = await showDialog<bool>(
          context: context,
          builder: (context) => const _OutdoorClassificationDialog(),
        );
        if (eligible == null) return;
        return controller.classifyLight(
          light,
          LightClassification.outdoorProperty,
          inferredOccupancyEligible: eligible,
        );
    }
  }
}

class _OutdoorClassificationDialog extends StatefulWidget {
  const _OutdoorClassificationDialog();

  @override
  State<_OutdoorClassificationDialog> createState() =>
      _OutdoorClassificationDialogState();
}

class _OutdoorClassificationDialogState
    extends State<_OutdoorClassificationDialog> {
  var eligible = false;

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text("Outside light behavior"),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text(
              "Outside lights do not automatically follow a blind outdoor "
              "section unless you explicitly enable it.",
            ),
            SwitchListTile(
              key: const Key("outside-inferred-toggle"),
              contentPadding: EdgeInsets.zero,
              value: eligible,
              onChanged: (value) => setState(() => eligible = value),
              title: const Text("Allow inferred outdoor occupancy"),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text("CANCEL"),
          ),
          FilledButton(
            key: const Key("save-outside-classification"),
            onPressed: () => Navigator.pop(context, eligible),
            child: const Text("SAVE"),
          ),
        ],
      );
}

class _CamerasView extends StatelessWidget {
  const _CamerasView({required this.controller});
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final runtime = controller.runtime!;
    if (runtime.cameras.isEmpty) {
      return const _EmptyState(
        icon: Icons.videocam_off_outlined,
        title: "No fixed cameras",
        detail:
            "Use the CLI or editor to discover, bind, and calibrate a camera.",
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.symmetric(vertical: 12),
      itemCount: runtime.cameras.length,
      itemBuilder: (context, index) {
        final camera = runtime.cameras[index];
        final good = camera.state == CameraConnectionState.online;
        return Card(
          child: ListTile(
            leading: Icon(
              good ? Icons.videocam : Icons.videocam_off,
              color: good ? const Color(0xff67e8ae) : const Color(0xffffae5e),
            ),
            title: Text(camera.name),
            subtitle: Text(
              "${_cameraStateLabel(camera.state)} · "
              "${camera.calibrated ? "calibrated" : "calibration required"}"
              "${camera.detail == null ? "" : "\n${camera.detail}"}",
            ),
            isThreeLine: camera.detail != null,
            trailing: controller.isOwner
                ? Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      _cloudInferenceIcon(camera),
                      Switch(
                        key: Key("cloud-inference-${camera.id}"),
                        value: camera.cloudFallbackEnabled,
                        onChanged: controller.busy
                            ? null
                            : (enabled) => _setCloudInference(
                                  context,
                                  camera,
                                  enabled,
                                ),
                      ),
                    ],
                  )
                : _cloudInferenceIcon(camera),
          ),
        );
      },
    );
  }

  Widget _cloudInferenceIcon(CameraStatus camera) => camera.cloudFallbackActive
      ? const Tooltip(
          message: "Encrypted cloud inference is active",
          child: Icon(Icons.cloud, color: Color(0xffffae5e)),
        )
      : camera.cloudFallbackEnabled
          ? const Tooltip(
              message: "Cloud fallback enabled but inactive",
              child: Icon(Icons.cloud_queue),
            )
          : const Tooltip(
              message: "Video remains on the property",
              child: Icon(Icons.home_filled),
            );

  Future<void> _setCloudInference(
    BuildContext context,
    CameraStatus camera,
    bool enabled,
  ) async {
    if (enabled) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text("Enable encrypted cloud inference?"),
          content: const Text(
            "When local inference is unavailable, bandwidth-limited frames "
            "may be application-encrypted to the inference worker. Frames "
            "are decrypted only in worker memory and are never stored.",
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text("CANCEL"),
            ),
            FilledButton(
              key: const Key("confirm-cloud-inference"),
              onPressed: () => Navigator.pop(context, true),
              child: const Text("ENABLE"),
            ),
          ],
        ),
      );
      if (confirmed != true) return;
    }
    await controller.setCameraCloudInference(camera, enabled);
  }
}

class _OccupancyView extends StatelessWidget {
  const _OccupancyView({required this.controller});
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final sections = controller.runtime!.sections;
    if (sections.isEmpty) {
      return const _EmptyState(
        icon: Icons.sensor_door_outlined,
        title: "No occupancy sections",
        detail: "Confirm sections and observed portals in the editor.",
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.symmetric(vertical: 12),
      itemCount: sections.length,
      itemBuilder: (context, index) {
        final section = sections[index];
        return Card(
          child: ListTile(
            leading: CircleAvatar(
              backgroundColor: section.uncertain
                  ? const Color(0x33ffae5e)
                  : const Color(0x3367e8ae),
              child: Text(
                "${section.count}",
                style: TextStyle(
                  color: section.uncertain
                      ? const Color(0xffffae5e)
                      : const Color(0xff67e8ae),
                  fontWeight: FontWeight.w900,
                ),
              ),
            ),
            title: Text(section.name),
            subtitle: Text(
              "${section.outdoor ? "Outside property section" : "Indoor section"}"
              " · ${section.inferredOccupancyEnabled ? "inferred automation enabled" : "inferred automation disabled"}"
              "${section.uncertain ? "\nCount requires reconciliation" : ""}",
            ),
            isThreeLine: section.uncertain,
            trailing: controller.canConfigure
                ? IconButton(
                    key: Key("reconcile-${section.sectionId}"),
                    tooltip: "Reconcile count",
                    onPressed: () => _reconcile(context, section),
                    icon: const Icon(Icons.edit),
                  )
                : null,
          ),
        );
      },
    );
  }

  Future<void> _reconcile(
    BuildContext context,
    SectionOccupancy section,
  ) async {
    final field = TextEditingController(text: section.count.toString());
    final count = await showDialog<int>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text("Reconcile ${section.name}"),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              "Enter the number of people currently in this section. "
              "This clears uncertain tokens.",
            ),
            const SizedBox(height: 14),
            TextField(
              key: const Key("occupancy-count"),
              controller: field,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: "People"),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text("CANCEL"),
          ),
          FilledButton(
            key: const Key("save-occupancy"),
            onPressed: () {
              final value = int.tryParse(field.text);
              if (value != null && value >= 0) Navigator.pop(context, value);
            },
            child: const Text("SAVE"),
          ),
        ],
      ),
    );
    field.dispose();
    if (count != null) await controller.reconcileOccupancy(section, count);
  }
}

class _MappingView extends StatelessWidget {
  const _MappingView({required this.home, required this.mapping});
  final HomeSummary home;
  final MappingController mapping;

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
        animation: mapping,
        builder: (context, _) {
          final capabilities = mapping.capabilities;
          final captureReady = capabilities?.canCapture == true &&
              mapping.edgePairingIssue == null;
          return ListView(
            padding: const EdgeInsets.all(18),
            children: [
              const _Brand(subtitle: "GUIDED PROPERTY MAPPING"),
              const SizedBox(height: 24),
              if (mapping.initializing)
                const Center(child: CircularProgressIndicator())
              else if (capabilities == null)
                _CapabilityNotice(
                  good: false,
                  title: "Mapping unavailable",
                  detail: mapping.statusDetail ??
                      "This device did not expose a capture adapter.",
                )
              else
                _CapabilityNotice(
                  good: captureReady,
                  title: mapping.edgePairingIssue != null
                      ? "Local edge pairing required"
                      : capabilities.canCapture
                          ? "Real camera feed ready"
                          : "Mapping unavailable",
                  detail: mapping.edgePairingIssue ??
                      capabilities.reason ??
                      "${_label(capabilities.platform)} · "
                          "${_depthLabel(capabilities.depthMode)}",
                ),
              const SizedBox(height: 12),
              Card(
                margin: EdgeInsets.zero,
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    children: [
                      _MetricRow(
                        label: "Frames captured this pass",
                        value: "${mapping.capturedFrames}",
                      ),
                      _MetricRow(
                        label: "Encrypted frames pending",
                        value: "${mapping.pendingFrames}",
                      ),
                      _MetricRow(
                        label: "Upload",
                        value: mapping.syncing
                            ? "Synchronizing"
                            : mapping.syncError == null
                                ? "Current"
                                : "Waiting for edge",
                      ),
                    ],
                  ),
                ),
              ),
              if (mapping.statusDetail != null)
                Padding(
                  padding: const EdgeInsets.only(top: 12),
                  child: Text(
                    mapping.statusDetail!,
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: Color(0xffa5b7c8)),
                  ),
                ),
              if (mapping.edgePairingIssue != null) ...[
                const SizedBox(height: 14),
                if (home.role == HouseholdRole.owner && mapping.canPairEdge)
                  OutlinedButton.icon(
                    key: const Key("pair-edge"),
                    onPressed:
                        mapping.pairing ? null : () => _pairEdge(context),
                    icon: const Icon(Icons.link),
                    label: Text(
                      mapping.pairing
                          ? "PAIRING LOCAL EDGE…"
                          : "PAIR LOCAL EDGE",
                    ),
                  )
                else
                  const Text(
                    "A property Owner must pair this phone with the local edge.",
                    textAlign: TextAlign.center,
                    style: TextStyle(color: Color(0xffffae5e)),
                  ),
              ],
              if (mapping.pairedEdgeFingerprint != null)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text(
                    "Paired edge fingerprint\n"
                    "${mapping.pairedEdgeFingerprint}",
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      color: Color(0xff67e8ae),
                      fontSize: 11,
                    ),
                  ),
                ),
              if (mapping.syncError != null)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text(
                    "Frames remain encrypted on this device. "
                    "${mapping.syncError}",
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: Color(0xffffae5e)),
                  ),
                ),
              const SizedBox(height: 20),
              if (!mapping.capturing)
                FilledButton.icon(
                  key: const Key("start-mapping"),
                  onPressed: captureReady
                      ? () => _run(context, () => mapping.start(home.id))
                      : null,
                  icon: const Icon(Icons.fiber_manual_record),
                  label: const Text("START MAPPING PASS"),
                )
              else ...[
                FilledButton.icon(
                  key: const Key("finish-mapping"),
                  onPressed: () => _run(context, mapping.finish),
                  style: FilledButton.styleFrom(
                    backgroundColor: const Color(0xffff795e),
                  ),
                  icon: const Icon(Icons.stop),
                  label: const Text("FINISH THIS PASS"),
                ),
                TextButton(
                  onPressed: () => _run(context, mapping.cancel),
                  child: const Text("CANCEL AND DELETE PASS"),
                ),
              ],
              if (mapping.pendingFrames > 0 && !mapping.syncing)
                TextButton.icon(
                  onPressed: mapping.sync,
                  icon: const Icon(Icons.sync),
                  label: const Text("RETRY UPLOAD"),
                ),
              const SizedBox(height: 12),
              const Text(
                "The phone camera is used only during this guided mapping "
                "pass. There is no synthetic room preview and no permanent "
                "phone monitoring.",
                textAlign: TextAlign.center,
                style: TextStyle(color: Color(0xff8297ab), fontSize: 12),
              ),
            ],
          );
        },
      );

  Future<void> _pairEdge(BuildContext context) async {
    final input = await showDialog<_PairEdgeInput>(
      context: context,
      builder: (context) => const _PairEdgeDialog(),
    );
    if (input == null || !context.mounted) return;
    try {
      final result = await mapping.pairEdge(
        homeId: home.id,
        endpoint: input.endpoint,
        pairingCode: input.code,
      );
      if (!context.mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            "Local edge paired. Fingerprint "
            "${result.edgeFingerprint.substring(0, 12)}…",
          ),
        ),
      );
    } catch (error) {
      if (!context.mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(error.toString())),
      );
    }
  }

  Future<void> _run(
    BuildContext context,
    Future<void> Function() operation,
  ) async {
    try {
      await operation();
    } catch (error) {
      if (!context.mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(error.toString())),
      );
    }
  }
}

class _PairEdgeInput {
  const _PairEdgeInput(this.endpoint, this.code);
  final String endpoint;
  final String code;
}

class _PairEdgeDialog extends StatefulWidget {
  const _PairEdgeDialog();

  @override
  State<_PairEdgeDialog> createState() => _PairEdgeDialogState();
}

class _PairEdgeDialogState extends State<_PairEdgeDialog> {
  final endpoint = TextEditingController();
  final code = TextEditingController();

  @override
  void dispose() {
    endpoint.dispose();
    code.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text("Pair local edge"),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                "In the LumenSight CLI, select this property and create a "
                "one-time mobile pairing code. Verify the HTTPS address shown "
                "by the CLI before continuing.",
              ),
              const SizedBox(height: 16),
              TextField(
                key: const Key("edge-endpoint"),
                controller: endpoint,
                keyboardType: TextInputType.url,
                autocorrect: false,
                decoration: const InputDecoration(
                  labelText: "Local edge HTTPS address",
                  hintText: "https://edge.example:7341",
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key("edge-pairing-code"),
                controller: code,
                autocorrect: false,
                textCapitalization: TextCapitalization.characters,
                decoration: const InputDecoration(
                  labelText: "One-time pairing code",
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text("CANCEL"),
          ),
          FilledButton(
            key: const Key("claim-edge"),
            onPressed: () {
              if (endpoint.text.trim().isEmpty || code.text.trim().isEmpty) {
                return;
              }
              Navigator.pop(
                context,
                _PairEdgeInput(endpoint.text.trim(), code.text.trim()),
              );
            },
            child: const Text("PAIR"),
          ),
        ],
      );
}

class _CapabilityNotice extends StatelessWidget {
  const _CapabilityNotice({
    required this.good,
    required this.title,
    required this.detail,
  });
  final bool good;
  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: good ? const Color(0x2267e8ae) : const Color(0x22ffae5e),
          border: Border.all(
            color: good ? const Color(0xff67e8ae) : const Color(0xffffae5e),
          ),
          borderRadius: BorderRadius.circular(14),
        ),
        child: Row(
          children: [
            Icon(
              good ? Icons.check_circle : Icons.info,
              color: good ? const Color(0xff67e8ae) : const Color(0xffffae5e),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title,
                      style: const TextStyle(fontWeight: FontWeight.w800)),
                  const SizedBox(height: 3),
                  Text(detail, style: const TextStyle(fontSize: 12)),
                ],
              ),
            ),
          ],
        ),
      );
}

class _MetricRow extends StatelessWidget {
  const _MetricRow({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 5),
        child: Row(
          children: [
            Expanded(child: Text(label)),
            Text(value, style: const TextStyle(fontWeight: FontWeight.w800)),
          ],
        ),
      );
}

class _StateChip extends StatelessWidget {
  const _StateChip({required this.label, required this.color});
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.12),
          border: Border.all(color: color.withValues(alpha: 0.5)),
          borderRadius: BorderRadius.circular(20),
        ),
        child: Text(
          label,
          style: TextStyle(color: color, fontSize: 11),
        ),
      );
}

class _EmptyState extends StatelessWidget {
  const _EmptyState({
    required this.icon,
    required this.title,
    required this.detail,
  });
  final IconData icon;
  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) => Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 56, color: const Color(0xff8297ab)),
              const SizedBox(height: 16),
              Text(title, style: const TextStyle(fontWeight: FontWeight.w800)),
              const SizedBox(height: 8),
              Text(
                detail,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Color(0xffa5b7c8)),
              ),
            ],
          ),
        ),
      );
}

class _InlineError extends StatelessWidget {
  const _InlineError(this.message);
  final String message;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Text(
          message,
          textAlign: TextAlign.center,
          style: const TextStyle(color: Color(0xffff795e)),
        ),
      );
}

String _label(String value) => value
    .replaceAll("_", " ")
    .replaceAllMapped(RegExp(r"([a-z])([A-Z])"), (m) => "${m[1]} ${m[2]}")
    .split(" ")
    .where((part) => part.isNotEmpty)
    .map((part) => "${part[0].toUpperCase()}${part.substring(1)}")
    .join(" ");

String _reportedLabel(ReportedLightState value) => switch (value) {
      ReportedLightState.on => "ON",
      ReportedLightState.off => "OFF",
      ReportedLightState.unknown => "UNKNOWN",
      ReportedLightState.unavailable => "UNAVAILABLE",
    };

String _cameraStateLabel(CameraConnectionState value) => switch (value) {
      CameraConnectionState.authError => "Authentication error",
      _ => _label(value.name),
    };

String _depthLabel(CaptureDepthMode value) => switch (value) {
      CaptureDepthMode.metric => "Metric depth",
      CaptureDepthMode.estimated => "RGB fallback; depth estimated at edge",
      CaptureDepthMode.unavailable => "Depth unavailable",
    };

String _timeLabel(DateTime value) {
  final local = value.toLocal();
  return "${local.year.toString().padLeft(4, "0")}-"
      "${local.month.toString().padLeft(2, "0")}-"
      "${local.day.toString().padLeft(2, "0")} "
      "${local.hour.toString().padLeft(2, "0")}:"
      "${local.minute.toString().padLeft(2, "0")}";
}
