part of "app.dart";

enum _Page {
  home("Home", Icons.home_outlined, Icons.home_rounded),
  lights("Lights", Icons.lightbulb_outline_rounded, Icons.lightbulb_rounded),
  cameras("Cameras", Icons.videocam_outlined, Icons.videocam_rounded),
  people("People", Icons.people_outline_rounded, Icons.people_rounded),
  map("Map", Icons.view_in_ar_outlined, Icons.view_in_ar_rounded);

  const _Page(this.label, this.icon, this.selected);
  final String label;
  final IconData icon;
  final IconData selected;
}

class _HomeShell extends StatefulWidget {
  const _HomeShell({required this.controller, required this.mapping});
  final AppController controller;
  final MappingController mapping;

  @override
  State<_HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<_HomeShell> {
  var _page = _Page.home;
  String? _focusId;

  void _open(_Page page, [String? id]) {
    setState(() {
      _page = page;
      _focusId = id;
    });
    if (page == _Page.map &&
        widget.controller.selectedHome!.role != HouseholdRole.viewer) {
      unawaited(widget.mapping.initialize());
      unawaited(widget.mapping.prepareHome(widget.controller.selectedHome!.id));
    }
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final home = controller.selectedHome!;
    final runtime = controller.runtime;
    final online = runtime?.edge.online ?? home.edgeOnline;
    final size = MediaQuery.sizeOf(context);
    final useRail = size.width >= 760 && size.height >= 520;
    final content = switch (_page) {
      _Page.home => _StatusView(controller: controller, open: _open),
      _Page.lights => _LightsView(controller: controller, focusId: _focusId),
      _Page.cameras => _CamerasView(controller: controller, focusId: _focusId),
      _Page.people => _OccupancyView(controller: controller, focusId: _focusId),
      _Page.map when home.role == HouseholdRole.viewer => const Center(
          child: _EmptyState(
              icon: Icons.lock_outline_rounded,
              title: "View only",
              detail: "An Owner or Manager can map this property.")),
      _Page.map => _MappingView(home: home, mapping: widget.mapping),
    };
    return Scaffold(
      appBar: AppBar(
        toolbarHeight:
            math.max(78, MediaQuery.textScalerOf(context).scale(46) + 20),
        titleSpacing: 12,
        title: Tooltip(
          message: "Switch property",
          child: InkWell(
            borderRadius: _rounded,
            onTap: controller.busy
                ? null
                : () {
                    if (widget.mapping.capturing ||
                        widget.mapping.starting ||
                        widget.mapping.stopping) {
                      _open(_Page.map);
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(
                            content: Text(
                                "Finish or cancel the pass before switching properties.")),
                      );
                    } else {
                      controller.clearSelection();
                    }
                  },
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                if (size.width >=
                    MediaQuery.textScalerOf(context).scale(372)) ...[
                  const CustomPaint(size: Size.square(34), painter: _Mark()),
                  const SizedBox(width: 12),
                ],
                Flexible(
                    child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                      Row(mainAxisSize: MainAxisSize.min, children: [
                        Flexible(
                            child: Text(home.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                    fontSize: 21,
                                    fontWeight: FontWeight.w700,
                                    letterSpacing: -.5))),
                        const SizedBox(width: 4),
                        const Icon(Icons.expand_more, color: _muted, size: 20),
                      ]),
                      const SizedBox(height: 3),
                      Row(mainAxisSize: MainAxisSize.min, children: [
                        Flexible(
                            child: _Status(
                                !controller.writable
                                    ? "Live updates paused"
                                    : online
                                        ? "Edge online"
                                        : "Edge offline",
                                color: !controller.writable
                                    ? _amber
                                    : online
                                        ? _green
                                        : _coral)),
                        if (controller.writable &&
                            size.width >=
                                MediaQuery.textScalerOf(context).scale(372))
                          Text("  ·  ${_label(home.role.name)}", style: _small),
                      ]),
                    ])),
              ]),
            ),
          ),
        ),
        actions: [
          const _SettingsButton(),
          IconButton(
            tooltip: "Refresh live state",
            onPressed: controller.busy ? null : controller.refreshRuntime,
            icon: const Icon(Icons.refresh_rounded),
          ),
          const SizedBox(width: 10),
        ],
        bottom: controller.busy
            ? const PreferredSize(
                preferredSize: Size.fromHeight(2),
                child: LinearProgressIndicator(minHeight: 2))
            : null,
      ),
      body: SafeArea(
          top: false,
          bottom: useRail,
          child: Row(children: [
            if (useRail)
              NavigationRail(
                selectedIndex: _page.index,
                onDestinationSelected: (i) => _open(_Page.values[i]),
                backgroundColor: _background,
                labelType: NavigationRailLabelType.all,
                destinations: [
                  for (final page in _Page.values)
                    NavigationRailDestination(
                      icon: Icon(page.icon),
                      selectedIcon: Icon(page.selected, color: _amber),
                      label: Text(page.label),
                    ),
                ],
              ),
            Expanded(
                child: Center(
                    child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 800),
              child: Column(children: [
                if (_page != _Page.map)
                  ListenableBuilder(
                    listenable: widget.mapping,
                    builder: (context, _) => widget.mapping.capturing
                        ? TextButton.icon(
                            onPressed: () => _open(_Page.map),
                            icon: const Icon(Icons.fiber_manual_record_rounded,
                                color: _coral, size: 16),
                            label:
                                const Text("Mapping in progress · View pass"),
                          )
                        : const SizedBox.shrink(),
                  ),
                if (controller.error == null &&
                    !controller.writable &&
                    !controller.busy &&
                    _Scope.of(context).settings.value.connections)
                  _ConnectionWarning(controller),
                if (controller.error != null)
                  MaterialBanner(
                    content: Text(controller.error!,
                        maxLines: 3, overflow: TextOverflow.ellipsis),
                    actions: [
                      if (!controller.writable)
                        TextButton(
                            onPressed: controller.busy
                                ? null
                                : controller.refreshRuntime,
                            child: const Text("Refresh")),
                      TextButton(
                          onPressed: controller.clearError,
                          child: const Text("Dismiss"))
                    ],
                  ),
                Expanded(
                  child: runtime == null
                      ? controller.busy
                          ? const Center(child: CircularProgressIndicator())
                          : Center(
                              child: FilledButton.icon(
                              icon: const Icon(Icons.refresh),
                              label: const Text("Retry connection"),
                              onPressed: controller.refreshRuntime,
                            ))
                      : content,
                ),
              ]),
            ))),
          ])),
      bottomNavigationBar: useRail
          ? null
          : NavigationBar(
              selectedIndex: _page.index,
              onDestinationSelected: (i) => _open(_Page.values[i]),
              destinations: [
                for (final page in _Page.values)
                  NavigationDestination(
                    icon: Icon(page.icon),
                    selectedIcon: Icon(page.selected, color: _amber),
                    label: page.label,
                  ),
              ],
            ),
    );
  }
}

bool _cameraFlag(CameraStatus camera) =>
    camera.state != CameraConnectionState.online || !camera.calibrated;

String? _lightFlag(LightRuntimeState light) {
  if (!light.connected) return "Disconnected";
  if (light.reported == ReportedLightState.unknown ||
      light.reported == ReportedLightState.unavailable) {
    return "No current reading";
  }
  if (light.desiredOn == (light.reported == ReportedLightState.on)) return null;
  return light.desiredOn ? "Off now · On requested" : "On now · Off requested";
}

typedef _OpenPage = void Function(_Page page, [String? id]);

class _StatusView extends StatelessWidget {
  const _StatusView({required this.controller, required this.open});
  final AppController controller;
  final _OpenPage open;

  @override
  Widget build(BuildContext context) {
    final runtime = controller.runtime!;
    final alerts = _Scope.of(context).settings.value;
    final issues = <_Issue>[
      if (alerts.connections)
        for (final camera in runtime.cameras.where(_cameraFlag))
          _Issue(
            icon: _Page.cameras.icon,
            color: _coral,
            name: camera.name,
            detail: camera.state == CameraConnectionState.online
                ? "Calibration needed"
                : "Camera · ${_cameraStateLabel(camera.state)}",
            onTap: () => open(_Page.cameras, camera.id),
          ),
      for (final light in runtime.lights)
        if ((!light.connected ||
                light.reported == ReportedLightState.unknown ||
                light.reported == ReportedLightState.unavailable)
            ? alerts.connections
            : alerts.automation)
          if (_lightFlag(light) case final String reason)
            _Issue(
                icon: _Page.lights.icon,
                color: _amber,
                name: light.displayName,
                detail: reason,
                onTap: () => open(_Page.lights, light.id)),
      if (alerts.automation)
        for (final section in runtime.sections.where((s) => s.uncertain))
          _Issue(
            icon: _Page.people.icon,
            color: _iris,
            name: section.name,
            detail:
                "Uncertain count · ${section.count} ${section.count == 1 ? "person" : "people"}",
            onTap: () => open(_Page.people, section.sectionId),
          ),
    ];
    final empty = runtime.cameras.isEmpty &&
        runtime.lights.isEmpty &&
        runtime.sections.isEmpty;
    final controls =
        Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      _ModeCard(controller: controller),
      const SizedBox(height: 14),
      _Metrics(runtime: runtime, open: open),
    ]);
    final attention =
        Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      if (issues.isNotEmpty) ...[
        Row(children: [
          const Expanded(child: Text("Needs attention", style: _heading)),
          Text("${issues.length}", style: _heading.copyWith(color: _amber)),
        ]),
        const SizedBox(height: 14),
        _Panel(
          padding: EdgeInsets.zero,
          child: Column(children: [
            for (final (index, issue) in issues.indexed) ...[
              if (index != 0)
                const Divider(
                    height: 1, indent: 72, endIndent: 16, color: _border),
              issue,
            ],
          ]),
        ),
      ] else if (empty)
        const _EmptyState(
          icon: Icons.home_work_outlined,
          title: "Set up this property",
          detail:
              "Open Home controls in the desktop editor to pair the edge and add devices. Map the rooms and confirm sections in the editor.",
        )
      else if (!alerts.connections || !alerts.automation)
        const _Panel(
            child: Text(
                "Some Home alerts are muted. Check individual tabs for all readings.",
                style: _detail))
      else if (runtime.edge.online && controller.writable)
        const _Panel(
            child: Row(children: [
          _Glyph(Icons.done_rounded, color: _green),
          SizedBox(width: 12),
          Expanded(
              child: Text("No issues in the latest readings.", style: _detail)),
        ])),
      const SizedBox(height: 22),
      Text(
          "World r${runtime.worldRevision}    ·    Config r${runtime.configRevision}    ·    Event ${runtime.eventSequence}",
          textAlign: TextAlign.center,
          style: _small),
    ]);
    return RefreshIndicator(
      onRefresh: controller.refreshRuntime,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(18, 8, 18, 24),
        children: [
          if (!runtime.edge.online)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Text(
                  "Readings may be out of date. Local automation may continue.",
                  style: _detail.copyWith(color: _coral)),
            ),
          LayoutBuilder(builder: (context, box) {
            if (box.maxWidth >= MediaQuery.textScalerOf(context).scale(630)) {
              return Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(child: controls),
                    const SizedBox(width: 22),
                    Expanded(child: attention),
                  ]);
            }
            return Column(
                children: [controls, const SizedBox(height: 26), attention]);
          }),
        ],
      ),
    );
  }
}

class _Issue extends StatelessWidget {
  const _Issue(
      {required this.icon,
      required this.color,
      required this.name,
      required this.detail,
      required this.onTap});
  final IconData icon;
  final Color color;
  final String name;
  final String detail;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 15, 14, 15),
          child: Row(children: [
            _Glyph(icon, color: color),
            const SizedBox(width: 14),
            Expanded(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                  Text(name,
                      style: const TextStyle(
                          fontSize: 16, fontWeight: FontWeight.w600)),
                  const SizedBox(height: 4),
                  Text(detail, style: _small),
                ])),
            const SizedBox(width: 8),
            const Icon(Icons.chevron_right, size: 20, color: _muted),
          ]),
        ),
      );
}

class _Metrics extends StatelessWidget {
  const _Metrics({required this.runtime, required this.open});
  final HomeRuntimeSnapshot runtime;
  final _OpenPage open;

  @override
  Widget build(BuildContext context) {
    final lights = runtime.lights
        .where((light) => light.reported == ReportedLightState.on);
    final cameras = runtime.cameras
        .where((camera) => camera.state == CameraConnectionState.online);
    final people =
        runtime.sections.fold<int>(0, (sum, room) => sum + room.count);
    final metrics = [
      (_Page.lights, "Lights on", lights.length, runtime.lights.length, _amber),
      (
        _Page.cameras,
        "Cameras online",
        cameras.length,
        runtime.cameras.length,
        _green
      ),
      (_Page.people, "People", people, null, _iris),
    ];
    return _Panel(
      padding: EdgeInsets.zero,
      child: LayoutBuilder(builder: (context, box) {
        final stack =
            box.maxWidth < MediaQuery.textScalerOf(context).scale(270);
        return Flex(
          direction: stack ? Axis.vertical : Axis.horizontal,
          crossAxisAlignment:
              stack ? CrossAxisAlignment.stretch : CrossAxisAlignment.center,
          children: [
            for (final (page, label, count, total, color) in metrics) ...[
              if (page != _Page.lights)
                if (stack)
                  const Divider(height: 1, color: _border)
                else
                  const SizedBox(
                      height: 58,
                      child: VerticalDivider(width: 1, color: _border)),
              Flexible(
                  flex: stack ? 0 : 1,
                  fit: stack ? FlexFit.loose : FlexFit.tight,
                  child: InkWell(
                    onTap: () => open(page),
                    child: Padding(
                      padding: EdgeInsets.symmetric(
                          vertical: 14, horizontal: stack ? 16 : 6),
                      child: Flex(
                          direction: stack ? Axis.horizontal : Axis.vertical,
                          children: [
                            Icon(page.icon, size: 22, color: color),
                            SizedBox(
                                width: stack ? 14 : 0, height: stack ? 0 : 6),
                            Text.rich(TextSpan(children: [
                              TextSpan(
                                  text: "$count",
                                  style: _heading.copyWith(fontSize: 23)),
                              if (total != null)
                                TextSpan(text: " / $total", style: _detail),
                            ])),
                            if (stack) ...[
                              const SizedBox(width: 10),
                              Expanded(
                                  child: Text(label,
                                      style: _small, textAlign: TextAlign.end)),
                            ] else ...[
                              const SizedBox(height: 3),
                              Text(label,
                                  style: _small, textAlign: TextAlign.center),
                            ],
                          ]),
                    ),
                  )),
            ],
          ],
        );
      }),
    );
  }
}

class _ModeCard extends StatelessWidget {
  const _ModeCard({required this.controller});
  final AppController controller;

  @override
  Widget build(BuildContext context) {
    final lifecycle = controller.runtime!.lifecycle;
    final active = lifecycle == HomeLifecycle.active;
    final (title, description) = switch (lifecycle) {
      HomeLifecycle.shadow => (
          "Shadow mode",
          "Decisions run without sending commands to your lights."
        ),
      HomeLifecycle.active => (
          "Automation active",
          "Physical light commands are enabled."
        ),
      HomeLifecycle.draft => (
          "Draft mode",
          "Complete setup and review the property in shadow mode."
        ),
      HomeLifecycle.degraded => (
          "Degraded",
          "Check the local edge and device connections."
        ),
    };
    return Container(
      decoration: const BoxDecoration(
        gradient: LinearGradient(
          colors: [Color(0xff24211e), Color(0xff36291b)],
          begin: Alignment.bottomLeft,
          end: Alignment.topRight,
        ),
        borderRadius: BorderRadius.all(Radius.circular(24)),
      ),
      clipBehavior: Clip.antiAlias,
      child: LayoutBuilder(builder: (context, box) {
        final art = box.maxWidth > MediaQuery.textScalerOf(context).scale(295);
        return Stack(children: [
          if (art)
            Positioned(
              right: 0,
              top: 0,
              bottom: 0,
              width: math.min(box.maxWidth * .40, 210.0),
              child: const CustomPaint(painter: _Pendant()),
            ),
          Padding(
            padding: EdgeInsets.fromLTRB(
                20, 21, art ? math.min(box.maxWidth * .32, 190) : 20, 20),
            child:
                Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text("AUTOMATION",
                  style: _eyebrow.copyWith(color: active ? _green : _amber)),
              const SizedBox(height: 9),
              Text(title, style: _title.copyWith(fontSize: 25)),
              const SizedBox(height: 7),
              Text(description,
                  style: _detail.copyWith(color: const Color(0xffd4cec6))),
              if (controller.isOwner &&
                  (active || lifecycle == HomeLifecycle.shadow)) ...[
                const SizedBox(height: 16),
                if (active)
                  OutlinedButton(
                    key: const Key("rollback-shadow"),
                    onPressed: controller.busy
                        ? null
                        : () =>
                            controller.setHomeLifecycle(HomeLifecycle.shadow),
                    child: const Text("Return to shadow"),
                  )
                else
                  FilledButton(
                    key: const Key("activate-home"),
                    onPressed: controller.busy
                        ? null
                        : () => _confirmActivation(context),
                    child: const Text("Review & enable"),
                  ),
              ],
            ]),
          ),
        ]);
      }),
    );
  }

  Future<void> _confirmActivation(BuildContext context) async {
    final reviewed = controller.runtime!;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: const Text("Enable physical automation?"),
        content: Text(
          "LumenSight will leave shadow mode at ${controller.selectedHome!.name} and may send light commands. "
          "The server checks mapping, cameras, portals, and fixtures before activation.",
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text("Cancel")),
          FilledButton(
            key: const Key("confirm-activate-home"),
            onPressed: () => Navigator.pop(context, true),
            child: const Text("Enable"),
          ),
        ],
      ),
    );
    if (confirmed != true || !context.mounted) return;
    final current = controller.runtime;
    if (current == null ||
        current.homeId != reviewed.homeId ||
        current.lifecycle != HomeLifecycle.shadow ||
        current.configRevision != reviewed.configRevision ||
        current.worldRevision != reviewed.worldRevision) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
            content: Text(
                "Property changed. Review it again before enabling automation.")),
      );
      return;
    }
    await controller.setHomeLifecycle(HomeLifecycle.active);
  }
}

// Decorative pendant on the automation card. No fixture state is inferred
// from this illustration. Current readings come from the snapshot below it.
class _Pendant extends CustomPainter {
  const _Pendant();

  @override
  void paint(Canvas canvas, Size size) {
    final scale = math.min(size.width / 140, size.height / 190);
    canvas.translate(size.width * .54, 0);
    canvas.scale(scale);
    const cone = Rect.fromLTRB(-76, 75, 76, 220);
    canvas.drawPath(
      Path()
        ..moveTo(-31, 75)
        ..lineTo(-86, 220)
        ..lineTo(86, 220)
        ..lineTo(31, 75)
        ..close(),
      Paint()
        ..shader = const LinearGradient(
          colors: [Color(0xe6ffb23e), Color(0x48ff9d26), Color(0x00ff8400)],
          stops: [0, .47, 1],
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
        ).createShader(cone),
    );
    canvas.drawCircle(
        const Offset(0, 94),
        82,
        Paint()
          ..shader = const RadialGradient(
            colors: [Color(0x99ffd082), Color(0x44ffaa42), Color(0x00ff9b00)],
          ).createShader(const Rect.fromLTRB(-82, 12, 82, 176)));
    canvas.drawLine(
        Offset.zero,
        const Offset(0, 44),
        Paint()
          ..color = const Color(0xff100f0f)
          ..strokeWidth = 2.5);
    canvas.drawRRect(
        RRect.fromRectAndRadius(
            const Rect.fromLTRB(-6, 36, 6, 54), const Radius.circular(3)),
        Paint()
          ..shader = const LinearGradient(colors: [
            Color(0xff683914),
            Color(0xffffdf9b),
            Color(0xff9b6120)
          ]).createShader(const Rect.fromLTRB(-6, 36, 6, 54)));
    final shade = Path()
      ..moveTo(-40, 78)
      ..cubicTo(-40, 36, 40, 36, 40, 78)
      ..close();
    canvas.drawPath(
        shade,
        Paint()
          ..shader = const LinearGradient(
            colors: [
              Color(0xffd19850),
              Color(0xff766044),
              Color(0xff39302a),
              Color(0xff171515),
              Color(0xff534137)
            ],
            stops: [0, .13, .36, .77, 1],
          ).createShader(const Rect.fromLTRB(-40, 48, 40, 78)));
    canvas.drawOval(const Rect.fromLTRB(-40, 74, 40, 84),
        Paint()..color = const Color(0xffffba4b));
    canvas.drawOval(const Rect.fromLTRB(-37, 76, 37, 83),
        Paint()..color = const Color(0xffffedb4));
    canvas.drawCircle(
        const Offset(0, 80), 6, Paint()..color = const Color(0xfffff6d5));
  }

  @override
  bool shouldRepaint(_Pendant oldDelegate) => false;
}
