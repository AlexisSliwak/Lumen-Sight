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
              !mapping.initializing &&
              !mapping.starting &&
              !mapping.stopping;
          final capturing = mapping.capturing;
          final title = mapping.starting
              ? "Starting camera…"
              : mapping.stopping
                  ? "Saving pass…"
                  : capturing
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
          final upload = mapping.paused
              ? "Paused"
              : mapping.syncing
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
                            onPressed: mapping.stopping || mapping.starting
                                ? null
                                : () => _run(context, mapping.finish),
                            icon: const Icon(Icons.stop_rounded),
                            label: const Text("Finish this pass"),
                          ),
                          TextButton(
                            onPressed: mapping.stopping || mapping.starting
                                ? null
                                : () => _confirmCancel(context),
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
              for (final draft in mapping.interrupted) ...[
                _Panel(
                    child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                      const Text("Interrupted mapping pass", style: _heading),
                      const SizedBox(height: 8),
                      Text(
                          "${draft.nextSequence} frames · ${draft.createdAt.toLocal().toString().split('.').first}",
                          style: _detail),
                      const SizedBox(height: 8),
                      const Text(
                          "Finish this pass with its saved frames. Start a new pass to record more.",
                          style: _detail),
                      if (draft.nextSequence > 0)
                        OutlinedButton(
                            onPressed: mapping.stopping ||
                                    mapping.syncing ||
                                    unpaired ||
                                    capturing
                                ? null
                                : () => _run(
                                    context,
                                    () =>
                                        mapping.recover(draft, discard: false)),
                            child: const Text("Finish and upload")),
                      TextButton(
                          onPressed:
                              mapping.stopping || mapping.syncing || capturing
                                  ? null
                                  : () async {
                                      if (await _confirm(
                                              context,
                                              "Discard saved pass?",
                                              "Delete these encrypted frames from the phone and request cancellation on this property’s edge? This cannot be undone.",
                                              "Discard") &&
                                          context.mounted) {
                                        await _run(
                                            context,
                                            () => mapping.recover(draft,
                                                discard: true));
                                      }
                                    },
                          child: const Text("Discard pass",
                              style: TextStyle(color: _coral)))
                    ])),
                const SizedBox(height: 18),
              ],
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
                      if (mapping.savedPasses.isNotEmpty)
                        TextButton(
                          onPressed: () => _savedPasses(context),
                          child: const Text("Saved mapping passes"),
                        ),
                      if (mapping.syncError != null)
                        _InlineError(
                            "Frames remain encrypted on this device. ${mapping.syncError}"),
                      if (mapping.syncError != null &&
                          home.role == HouseholdRole.owner &&
                          !unpaired &&
                          mapping.canPairEdge &&
                          !capturing &&
                          !mapping.syncing)
                        TextButton(
                            onPressed: mapping.pairing
                                ? null
                                : () => _pairEdge(context),
                            child: const Text("Pair this phone again")),
                      if (mapping.syncing) ...[
                        const LinearProgressIndicator(),
                        TextButton(
                            onPressed:
                                mapping.paused ? null : mapping.pauseUploads,
                            child: Text(
                                mapping.paused ? "Pausing…" : "Pause uploads")),
                      ],
                      if ((mapping.paused || mapping.canRetry) &&
                          !mapping.syncing)
                        TextButton.icon(
                          onPressed: mapping.resumeUploads,
                          icon: const Icon(Icons.sync),
                          label: Text(mapping.paused
                              ? "Resume uploads"
                              : "Retry upload"),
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
    final result = await showDialog<LocalEdgePairingResult>(
      context: context,
      barrierDismissible: false,
      builder: (context) => _PairEdgeDialog(mapping, home.id),
    );
    if (result == null || !context.mounted) return;
    _message(context,
        "Local edge paired. Fingerprint ${result.edgeFingerprint.substring(0, 12)}…");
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

Future<void> _savedPasses(BuildContext context) {
  final mapping = _Scope.of(context).mapping;
  return Navigator.push<void>(
      context, MaterialPageRoute(builder: (_) => _SavedPassesScreen(mapping)));
}

class _SavedPassesScreen extends StatefulWidget {
  const _SavedPassesScreen(this.mapping);
  final MappingController mapping;

  @override
  State<_SavedPassesScreen> createState() => _SavedPassesScreenState();
}

class _SavedPassesScreenState extends State<_SavedPassesScreen> {
  late Future<void> _load = widget.mapping.loadSavedPasses();

  Future<void> _discard(CapturePass pass, String state, String when) async {
    if (!await _confirm(
            context,
            "Discard saved pass?",
            "Remove the ${state.toLowerCase()} pass from $when? This permanently deletes its remaining frames from this phone. It won’t affect the edge.",
            "Discard pass") ||
        !mounted) {
      return;
    }
    try {
      await widget.mapping.discardLocalPass(pass);
      if (mounted) _message(context, "Pass removed from this phone.");
    } on Object {
      if (mounted) {
        _message(context,
            "Couldn’t remove this pass. Check the saved list and try again.");
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final mapping = widget.mapping;
    return Scaffold(
      appBar: AppBar(title: const Text("Saved passes")),
      body: FutureBuilder<void>(
        future: _load,
        builder: (context, result) {
          if (result.hasError) {
            return _SettingsList(children: [
              const _InlineError(
                  "Can’t read saved passes. Unlock this phone and check device storage."),
              OutlinedButton(
                  onPressed: () =>
                      setState(() => _load = mapping.loadSavedPasses()),
                  child: const Text("Retry")),
            ]);
          }
          if (result.connectionState != ConnectionState.done) {
            return const Center(child: CircularProgressIndicator());
          }
          return ListenableBuilder(
              listenable: mapping,
              builder: (context, _) {
                final passes = mapping.savedPasses.toList();
                return _SettingsList(alignment: Alignment.topCenter, children: [
                  const Text("On this phone", style: _heading),
                  const SizedBox(height: 8),
                  const Text(
                      "Includes all properties. To upload a pass, open Map for the original property.",
                      style: _detail),
                  if (mapping.busy)
                    const Text(
                        "Finish capturing or pause uploads before discarding a pass.",
                        style: _detail),
                  if (passes.isEmpty)
                    const Padding(
                        padding: EdgeInsets.only(top: 24),
                        child: Text("No saved passes on this phone.",
                            style: _detail)),
                  for (final pass in passes) _pass(pass),
                ]);
              });
        },
      ),
    );
  }

  Widget _pass(CapturePass pass) {
    final local = pass.createdAt.toLocal();
    final date = MaterialLocalizations.of(context).formatShortDate(local);
    final when = "$date · ${TimeOfDay.fromDateTime(local).format(context)}";
    final interrupted = pass.state == CapturePassState.interrupted;
    final state = interrupted ? "Interrupted" : "Finished";
    final pending = pass.pendingFrames;
    return Padding(
        padding: const EdgeInsets.only(top: 16),
        child: _Panel(
          child:
              Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Row(children: [
              Icon(
                  interrupted
                      ? Icons.pause_circle_outline
                      : Icons.cloud_upload_outlined,
                  color: interrupted ? _amber : _iris,
                  size: 22),
              const SizedBox(width: 9),
              Expanded(child: Text(state, style: _heading)),
            ]),
            const SizedBox(height: 10),
            Text(when, style: _detail),
            Text(
                pass.nextSequence == 0
                    ? "No frames recorded"
                    : pending == 0
                        ? (interrupted
                            ? "All frames sent"
                            : "Awaiting confirmation")
                        : "$pending encrypted ${pending == 1 ? 'frame' : 'frames'} pending",
                style: _detail),
            const SizedBox(height: 8),
            TextButton(
                style: TextButton.styleFrom(foregroundColor: _coral),
                onPressed: widget.mapping.busy
                    ? null
                    : () => _discard(pass, state, when),
                child: const Text("Discard from phone")),
          ]),
        ));
  }
}

class _PairEdgeDialog extends StatefulWidget {
  const _PairEdgeDialog(this.mapping, this.home);
  final MappingController mapping;
  final String home;

  @override
  State<_PairEdgeDialog> createState() => _PairEdgeDialogState();
}

class _PairEdgeDialogState extends State<_PairEdgeDialog> {
  final endpoint = TextEditingController();
  final code = TextEditingController();
  String? error;
  bool working = false;
  Future<void> claim() async {
    if (working) return;
    if (endpoint.text.trim().isEmpty || code.text.trim().isEmpty) {
      setState(
          () => error = "Enter the address and one-time code from the editor.");
      return;
    }
    setState(() {
      working = true;
      error = null;
    });
    try {
      final result = await widget.mapping.pairEdge(
          homeId: widget.home,
          endpoint: endpoint.text.trim(),
          pairingCode: code.text.trim());
      if (mounted) Navigator.pop(context, result);
    } on Object catch (exception) {
      if (!mounted) return;
      setState(() {
        working = false;
        error = exception is LocalEdgePairingException
            ? exception.message
            : "Couldn’t confirm pairing. Check paired phones in the editor before requesting a new code.";
      });
    }
  }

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
                "In the desktop editor, open Home controls for this property. "
                "Choose Property edge, then Pair a phone. Check the HTTPS address "
                "shown in the editor before continuing.",
              ),
              const SizedBox(height: 16),
              TextField(
                key: const Key("edge-endpoint"),
                enabled: !working,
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
                enabled: !working,
                enableSuggestions: false,
                controller: code,
                autocorrect: false,
                textCapitalization: TextCapitalization.characters,
                decoration: const InputDecoration(
                  labelText: "One-time pairing code",
                ),
              ),
              if (working) const LinearProgressIndicator(),
              if (error != null) _InlineError(error!),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: working ? null : () => Navigator.pop(context),
            child: const Text("CANCEL"),
          ),
          FilledButton(
            key: const Key("claim-edge"),
            onPressed: working ? null : claim,
            child: Text(working ? "PAIRING…" : "PAIR"),
          ),
        ],
      );
}
