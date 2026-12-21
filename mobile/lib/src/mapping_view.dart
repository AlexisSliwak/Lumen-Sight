part of "app.dart";

class _MappingView extends StatelessWidget {
  const _MappingView({required this.home, required this.mapping});
  final HomeSummary home;
  final MappingController mapping;

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
        animation: mapping,
        builder: (context, _) {
          final capabilities = mapping.capabilities;
          final unpaired = mapping.edgePairingIssue != null;
          final ready = capabilities?.canCapture == true &&
              mapping.spool != null &&
              !unpaired &&
              !mapping.initializing;
          final capturing = mapping.capturing;
          final title = capturing
              ? "Mapping in progress"
              : unpaired
                  ? "Local edge pairing required"
                  : ready
                      ? "Ready to capture"
                      : "Mapping unavailable";
          final detail = unpaired
              ? mapping.edgePairingIssue!
              : capabilities == null
                  ? mapping.statusDetail ??
                      "This device did not expose a capture adapter."
                  : capabilities.reason ??
                      "${_label(capabilities.platform)} · ${_depthLabel(capabilities.depthMode)}";
          final upload = mapping.syncing
              ? "Synchronizing"
              : mapping.syncError != null
                  ? "Waiting for edge"
                  : mapping.pendingFrames > 0
                      ? "Pending"
                      : "No pending frames";
          return ListView(
            padding: const EdgeInsets.fromLTRB(18, 12, 18, 24),
            children: [
              const Text("Guided mapping", style: _title),
              const SizedBox(height: 8),
              const Text("Capture a pass through your property.",
                  style: _detail),
              const SizedBox(height: 22),
              _Panel(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (mapping.initializing)
                        const Center(child: CircularProgressIndicator())
                      else ...[
                        Row(children: [
                          _Glyph(
                              capturing
                                  ? Icons.fiber_manual_record_rounded
                                  : unpaired
                                      ? Icons.link
                                      : ready
                                          ? Icons.view_in_ar
                                          : Icons.no_photography_outlined,
                              color: capturing
                                  ? _coral
                                  : ready
                                      ? _green
                                      : _amber),
                          const SizedBox(width: 14),
                          Expanded(child: Text(title, style: _heading)),
                        ]),
                        const SizedBox(height: 14),
                        Text(detail, style: _detail),
                        if (unpaired && capabilities?.reason != null) ...[
                          const SizedBox(height: 8),
                          Text(capabilities!.reason!, style: _detail),
                        ],
                        if (mapping.statusDetail != null &&
                            (capabilities?.reason == null || capturing) &&
                            mapping.statusDetail != detail) ...[
                          const SizedBox(height: 10),
                          Text(mapping.statusDetail!, style: _detail),
                        ],
                        const SizedBox(height: 20),
                        if (capturing) ...[
                          FilledButton.icon(
                            key: const Key("finish-mapping"),
                            onPressed: () => _run(context, mapping.finish),
                            icon: const Icon(Icons.stop_rounded),
                            label: const Text("Finish this pass"),
                          ),
                          TextButton(
                            onPressed: () => _confirmCancel(context),
                            style:
                                TextButton.styleFrom(foregroundColor: _coral),
                            child: const Text("Cancel and delete pass"),
                          ),
                        ] else if (unpaired) ...[
                          if (home.role == HouseholdRole.owner &&
                              mapping.canPairEdge)
                            FilledButton.icon(
                              key: const Key("pair-edge"),
                              onPressed: mapping.pairing
                                  ? null
                                  : () => _pairEdge(context),
                              icon: const Icon(Icons.link),
                              label: Text(mapping.pairing
                                  ? "Pairing local edge…"
                                  : "Pair local edge"),
                            )
                          else
                            Text(
                                home.role == HouseholdRole.owner
                                    ? "Pairing is unavailable in this build."
                                    : "A property Owner must pair this phone with the local edge.",
                                style: const TextStyle(color: _amber)),
                        ] else
                          FilledButton.icon(
                            key: const Key("start-mapping"),
                            onPressed: ready
                                ? () =>
                                    _run(context, () => mapping.start(home.id))
                                : null,
                            icon:
                                const Icon(Icons.fiber_manual_record, size: 16),
                            label: const Text("Start mapping pass"),
                          ),
                      ],
                    ]),
              ),
              if (mapping.pairedEdgeFingerprint != null) ...[
                const SizedBox(height: 14),
                SelectableText(
                    "Paired edge fingerprint\n${mapping.pairedEdgeFingerprint}",
                    style: _small.copyWith(color: _green)),
              ],
              const SizedBox(height: 24),
              const Text("Pass details", style: _heading),
              const SizedBox(height: 12),
              _Panel(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _MetricRow(
                          label: "Frames captured",
                          value: "${mapping.capturedFrames}"),
                      _MetricRow(
                          label: "Encrypted frames pending",
                          value: "${mapping.pendingFrames}"),
                      _MetricRow(label: "Upload", value: upload),
                      if (mapping.syncError != null)
                        _InlineError(
                            "Frames remain encrypted on this device. ${mapping.syncError}"),
                      if (mapping.pendingFrames > 0 && !mapping.syncing)
                        TextButton.icon(
                          onPressed: mapping.sync,
                          icon: const Icon(Icons.sync),
                          label: const Text("Retry upload"),
                        ),
                    ]),
              ),
              const SizedBox(height: 22),
              const Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.lock_outline_rounded, color: _muted, size: 17),
                    SizedBox(width: 10),
                    Expanded(
                        child: Text(
                      "Your phone camera is used only during a mapping pass. Pending frames stay encrypted on this phone.",
                      style: _small,
                    )),
                  ]),
            ],
          );
        },
      );

  Future<void> _confirmCancel(BuildContext context) async {
    final id = mapping.activePass?.captureId;
    final discard = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: const Text("Delete this mapping pass?"),
        content: const Text(
            "This stops capture and deletes the local frames for this pass."),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text("Keep mapping")),
          TextButton(
              onPressed: () => Navigator.pop(context, true),
              style: TextButton.styleFrom(foregroundColor: _coral),
              child: const Text("Delete pass")),
        ],
      ),
    );
    if (discard == true &&
        context.mounted &&
        id != null &&
        mapping.activePass?.captureId == id) {
      await _run(context, mapping.cancel);
    }
  }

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
