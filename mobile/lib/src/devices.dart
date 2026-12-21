part of "app.dart";

enum _LightAction {
  resumeAuto,
  forceOn,
  forceOff,
  classifyIndoor,
  classifyOutdoor,
}

class _LightsView extends StatelessWidget {
  const _LightsView({required this.controller, this.focusId});
  final AppController controller;

  final String? focusId;

  @override
  Widget build(BuildContext context) {
    final lights = controller.runtime!.lights;
    final on = lights.where((light) => light.reported == ReportedLightState.on);
    return _DeviceList<LightRuntimeState>(
      title: "Lighting",
      summary:
          "${on.length} of ${lights.length} ${lights.length == 1 ? "light" : "lights"} reported on",
      entries: lights,
      focusId: focusId,
      idOf: (light) => light.id,
      nameOf: (light) => light.displayName,
      flagged: (light) => _lightFlag(light) != null,
      empty: const _EmptyState(
        icon: Icons.lightbulb_outline,
        title: "No managed lights",
        detail:
            "Open Home controls in the desktop editor and choose Lights to add Home Assistant fixtures.",
      ),
      buildEntry: (light) {
        final actual = _reportedLabel(light.reported);
        final lit = light.reported == ReportedLightState.on;
        final flag = _lightFlag(light);
        final outside =
            light.classification == LightClassification.outdoorProperty;
        return _Panel(
          key: ValueKey(light.id),
          child:
              Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              _Glyph(
                  lit
                      ? Icons.lightbulb_rounded
                      : Icons.lightbulb_outline_rounded,
                  color: lit ? _amber : _muted),
              const SizedBox(width: 12),
              Expanded(
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                    Text(light.displayName, style: _heading),
                    const SizedBox(height: 4),
                    Text(
                        "${outside ? "Outside" : "Indoor"} · ${light.zoneNames.isEmpty ? "Unassigned" : light.zoneNames.join(", ")}",
                        style: _small),
                  ])),
              if (controller.canConfigure)
                PopupMenuButton<_LightAction>(
                  key: Key("light-actions-${light.id}"),
                  enabled: !controller.busy,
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
            ]),
            const SizedBox(height: 18),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 15),
              decoration: BoxDecoration(
                  color: _background, borderRadius: BorderRadius.circular(14)),
              child: LayoutBuilder(builder: (context, box) {
                final stack =
                    box.maxWidth < MediaQuery.textScalerOf(context).scale(250);
                final readings = [
                  Text("Actual: $actual",
                      style: TextStyle(
                          fontSize: 15,
                          color: lit ? _amber : _text,
                          fontWeight: FontWeight.w600)),
                  Text("Desired: ${light.desiredOn ? "ON" : "OFF"}",
                      style: TextStyle(
                          fontSize: 15,
                          color: light.desiredOn ? _amber : _text,
                          fontWeight: FontWeight.w600)),
                ];
                if (stack || actual == "UNAVAILABLE" || actual == "UNKNOWN") {
                  return Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        readings.first,
                        const SizedBox(height: 8),
                        readings.last,
                      ]);
                }
                return Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      readings.first,
                      const Icon(Icons.arrow_forward_rounded,
                          size: 16, color: _muted),
                      readings.last,
                    ]);
              }),
            ),
            const SizedBox(height: 12),
            _Status(
                flag == null
                    ? "In sync"
                    : light.connected &&
                            actual != "UNKNOWN" &&
                            actual != "UNAVAILABLE"
                        ? "State mismatch"
                        : flag,
                color: flag == null ? _green : _amber),
            const Divider(height: 30, color: _border),
            _MetricRow(label: "Mode", value: _label(light.mode.name)),
            _MetricRow(
                label: "Connection",
                value: light.connected ? "Connected" : "Disconnected"),
            if (outside)
              _MetricRow(
                  label: "Inferred occupancy",
                  value: light.inferredOccupancyEligible ? "Allowed" : "Off"),
            _MetricRow(
                label: "Reason",
                value:
                    light.lastReason.isEmpty ? "—" : _label(light.lastReason)),
            if (light.observedAt != null)
              _MetricRow(
                  label: "Reported", value: _timeLabel(light.observedAt!)),
          ]),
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
          inferredOccupancyEligible: controller.isOwner,
        );
      case _LightAction.classifyOutdoor:
        final eligible = await showDialog<bool>(
          context: context,
          builder: (context) =>
              _OutdoorClassificationDialog(canEnable: controller.isOwner),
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
  const _OutdoorClassificationDialog({required this.canEnable});
  final bool canEnable;

  @override
  State<_OutdoorClassificationDialog> createState() =>
      _OutdoorClassificationDialogState();
}

class _OutdoorClassificationDialogState
    extends State<_OutdoorClassificationDialog> {
  var eligible = false;

  @override
  Widget build(BuildContext context) => AlertDialog(
        scrollable: true,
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
              onChanged: widget.canEnable
                  ? (value) => setState(() => eligible = value)
                  : null,
              subtitle: widget.canEnable
                  ? null
                  : const Text("Only the Owner can enable this."),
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
  const _CamerasView({required this.controller, this.focusId});
  final AppController controller;

  final String? focusId;

  @override
  Widget build(BuildContext context) {
    final cameras = controller.runtime!.cameras;
    final online =
        cameras.where((camera) => camera.state == CameraConnectionState.online);
    return _DeviceList<CameraStatus>(
      title: "Camera health",
      summary: "${online.length} of ${cameras.length} online",
      entries: cameras,
      focusId: focusId,
      idOf: (camera) => camera.id,
      nameOf: (camera) => camera.name,
      flagged: _cameraFlag,
      empty: const _EmptyState(
        icon: Icons.videocam_off_outlined,
        title: "No fixed cameras",
        detail:
            "Open Home controls in the desktop editor and choose Cameras to discover, bind and calibrate a camera.",
      ),
      buildEntry: (camera) {
        final good = camera.state == CameraConnectionState.online;
        final color = good ? _green : _coral;
        return _Panel(
          key: ValueKey(camera.id),
          child:
              Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              _Glyph(
                  good ? Icons.videocam_outlined : Icons.videocam_off_outlined,
                  color: color),
              const SizedBox(width: 14),
              Expanded(
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                    Text(camera.name, style: _heading),
                    const SizedBox(height: 5),
                    _Status(_cameraStateLabel(camera.state), color: color),
                  ])),
            ]),
            if (camera.detail != null) ...[
              const SizedBox(height: 16),
              Text(camera.detail!, style: _detail),
            ],
            const SizedBox(height: 10),
            _MetricRow(
                label: "Calibration",
                value: camera.calibrated ? "Ready" : "Required"),
            const Divider(height: 30, color: _border),
            Row(children: [
              _cloudInferenceIcon(camera),
              const SizedBox(width: 12),
              Expanded(
                  child: Text("Cloud fallback",
                      style: _heading.copyWith(fontSize: 16))),
              if (controller.isOwner)
                Semantics(
                  label: "Cloud fallback for ${camera.name}",
                  child: Switch(
                    key: Key("cloud-inference-${camera.id}"),
                    value: camera.cloudFallbackEnabled,
                    onChanged: controller.busy
                        ? null
                        : (enabled) =>
                            _setCloudInference(context, camera, enabled),
                  ),
                ),
            ]),
            const SizedBox(height: 6),
            Text(
                camera.cloudFallbackActive
                    ? "Encrypted cloud inference is active. Frames are processed in worker memory."
                    : camera.cloudFallbackEnabled
                        ? "Enabled. Local inference is preferred when available."
                        : "Off. Video stays on the property.",
                style: _detail),
          ]),
        );
      },
    );
  }

  Widget _cloudInferenceIcon(CameraStatus camera) => camera.cloudFallbackActive
      ? const Tooltip(
          message: "Encrypted cloud inference is active",
          child: Icon(Icons.cloud, color: _amber),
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
          scrollable: true,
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
  const _OccupancyView({required this.controller, this.focusId});
  final AppController controller;

  final String? focusId;

  @override
  Widget build(BuildContext context) {
    final sections = controller.runtime!.sections;
    final count = sections.fold<int>(0, (sum, room) => sum + room.count);
    return _DeviceList<SectionOccupancy>(
      title: "Occupancy",
      summary:
          "$count ${count == 1 ? "person" : "people"} counted across ${sections.length} ${sections.length == 1 ? "section" : "sections"}",
      entries: sections,
      focusId: focusId,
      idOf: (section) => section.sectionId,
      nameOf: (section) => section.name,
      flagged: (section) => section.uncertain,
      empty: const _EmptyState(
        icon: Icons.sensor_door_outlined,
        title: "No occupancy sections",
        detail: "Confirm sections and observed portals in the editor.",
      ),
      buildEntry: (section) => _Panel(
        key: ValueKey(section.sectionId),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            _Glyph(
                section.outdoor
                    ? Icons.yard_outlined
                    : Icons.meeting_room_outlined,
                color: _iris),
            const SizedBox(width: 14),
            Expanded(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                  Text(section.name, style: _heading),
                  const SizedBox(height: 4),
                  Text(
                      section.outdoor
                          ? "Outside property section"
                          : "Indoor section",
                      style: _small),
                ])),
            const SizedBox(width: 12),
            Text("${section.count}", style: _title),
            const SizedBox(width: 6),
            const Icon(Icons.person_outline_rounded, color: _muted, size: 21),
          ]),
          const Divider(height: 32, color: _border),
          _Status(
              section.uncertain
                  ? "Count requires reconciliation"
                  : "Confirmed count",
              color: section.uncertain ? _amber : _green),
          const SizedBox(height: 9),
          Text(
              "Inferred automation ${section.inferredOccupancyEnabled ? "enabled" : "disabled"}",
              style: _detail),
          if (controller.canConfigure) ...[
            const SizedBox(height: 18),
            SizedBox(
                width: double.infinity,
                child: OutlinedButton.icon(
                  key: Key("reconcile-${section.sectionId}"),
                  icon: const Icon(Icons.edit_outlined, size: 18),
                  label: const Text("Review count"),
                  onPressed: controller.busy
                      ? null
                      : () => _reconcile(context, section),
                )),
          ],
        ]),
      ),
    );
  }

  Future<void> _reconcile(
      BuildContext context, SectionOccupancy section) async {
    var input = section.count.toString();
    final form = GlobalKey<FormState>();
    final count = await showDialog<int>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: Text("Reconcile ${section.name}"),
        content: Form(
            key: form,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                    "Enter the number of people currently in this section. This clears uncertain tokens."),
                const SizedBox(height: 16),
                TextFormField(
                  key: const Key("occupancy-count"),
                  initialValue: input,
                  keyboardType: TextInputType.number,
                  onChanged: (value) => input = value.trim(),
                  validator: (value) => (int.tryParse(input) ?? -1) < 0
                      ? "Enter zero or a positive whole number."
                      : null,
                  decoration: const InputDecoration(labelText: "People"),
                ),
              ],
            )),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text("Cancel")),
          FilledButton(
            key: const Key("save-occupancy"),
            onPressed: () {
              if (form.currentState!.validate()) {
                Navigator.pop(context, int.parse(input));
              }
            },
            child: const Text("Save"),
          ),
        ],
      ),
    );
    if (count == null || !context.mounted) return;
    final current = controller.runtime?.sections
        .where((item) => item.sectionId == section.sectionId)
        .firstOrNull;
    if (current == null ||
        current.count != section.count ||
        current.uncertain != section.uncertain) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
            content: Text(
                "Count changed. Review the latest reading before saving.")),
      );
      return;
    }
    await controller.reconcileOccupancy(current, count);
  }
}

class _DeviceList<T> extends StatefulWidget {
  const _DeviceList({
    required this.title,
    required this.summary,
    required this.entries,
    required this.focusId,
    required this.idOf,
    required this.nameOf,
    required this.flagged,
    required this.empty,
    required this.buildEntry,
  });
  final String title;
  final String summary;
  final List<T> entries;
  final String? focusId;
  final String Function(T) idOf;
  final String Function(T) nameOf;
  final bool Function(T) flagged;
  final Widget empty;
  final Widget Function(T) buildEntry;

  @override
  State<_DeviceList<T>> createState() => _DeviceListState<T>();
}

class _DeviceListState<T> extends State<_DeviceList<T>> {
  var _onlyIssues = false;
  var _term = "";

  @override
  Widget build(BuildContext context) {
    final hasSearch = widget.entries.length > 4 || _term.isNotEmpty;
    final flagged = widget.entries.where(widget.flagged).toList();
    final entries = _onlyIssues
        ? flagged
        : [
            ...flagged,
            ...widget.entries.where((entry) => !widget.flagged(entry)),
          ];
    final target =
        entries.indexWhere((entry) => widget.idOf(entry) == widget.focusId);
    if (target > 0) entries.insert(0, entries.removeAt(target));
    if (_term.isNotEmpty) {
      entries.removeWhere(
          (entry) => !widget.nameOf(entry).toLowerCase().contains(_term));
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(18, 12, 18, 24),
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      itemCount: 1 + entries.length,
      itemBuilder: (context, index) {
        if (index > 0) {
          return Padding(
            padding: const EdgeInsets.only(bottom: 14),
            child: widget.buildEntry(entries[index - 1]),
          );
        }
        return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(children: [
                Expanded(child: Text(widget.title, style: _title)),
                if (widget.entries.length > 1 || _onlyIssues)
                  IconButton(
                    isSelected: _onlyIssues,
                    tooltip: _onlyIssues ? "Show all" : "Show issues only",
                    icon: const Icon(Icons.filter_list_rounded),
                    selectedIcon: const Icon(Icons.filter_list_off_rounded,
                        color: _amber),
                    onPressed: () => setState(() => _onlyIssues = !_onlyIssues),
                  ),
              ]),
              if (widget.entries.isNotEmpty) ...[
                const SizedBox(height: 6),
                Text(_onlyIssues ? "Showing issues only" : widget.summary,
                    style: _detail),
              ],
              if (hasSearch) ...[
                const SizedBox(height: 16),
                TextField(
                  decoration: const InputDecoration(
                      hintText: "Search by name",
                      prefixIcon: Icon(Icons.search)),
                  onChanged: (value) =>
                      setState(() => _term = value.trim().toLowerCase()),
                ),
              ],
              const SizedBox(height: 22),
              if (widget.entries.isEmpty)
                widget.empty
              else if (entries.isEmpty)
                Text(
                    _term.isEmpty
                        ? "No issues to review."
                        : "No matching results.",
                    style: _detail),
            ]);
      },
    );
  }
}
