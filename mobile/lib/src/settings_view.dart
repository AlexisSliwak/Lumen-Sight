part of "app.dart";

class _Scope extends InheritedNotifier<AppSettings> {
  const _Scope(
      {required AppSettings settings,
      required this.controller,
      required this.mapping,
      required super.child})
      : super(notifier: settings);
  final AppController controller;
  final MappingController mapping;
  AppSettings get settings => notifier!;
  static _Scope of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_Scope>()!;
}

void _settings(BuildContext context) => Navigator.of(context)
    .push<void>(MaterialPageRoute(builder: (_) => const _SettingsScreen()));

class _SettingsButton extends StatelessWidget {
  const _SettingsButton();
  @override
  Widget build(BuildContext context) => IconButton(
      tooltip: "Settings & help",
      onPressed: () => _settings(context),
      icon: const Icon(Icons.settings_outlined));
}

class _ConnectionWarning extends StatelessWidget {
  const _ConnectionWarning(this.controller);
  final AppController controller;
  @override
  Widget build(BuildContext context) => Material(
      color: _raised,
      child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 8, 4),
          child: Row(children: [
            const Icon(Icons.sync_problem_outlined, color: _amber, size: 20),
            const SizedBox(width: 10),
            const Expanded(
                child: Text(
                    "Last known readings. Refresh before making changes.",
                    style: _small)),
            TextButton(
                onPressed: controller.refreshRuntime,
                child: const Text("Retry")),
          ])));
}

const _permission =
    "Check GitHub Releases at launch and every 24 hours while using the app. No property data is sent. Your phone’s store handles downloads.";

class _Consent extends StatelessWidget {
  const _Consent(this.settings);
  final AppSettings settings;
  @override
  Widget build(BuildContext context) => Scaffold(
      body: SafeArea(
          child: Center(
              child: SingleChildScrollView(
                  padding: const EdgeInsets.all(26),
                  child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 396),
                      child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            const _Brand(),
                            const SizedBox(height: 36),
                            const Text("Check for updates automatically?",
                                style: _title),
                            const SizedBox(height: 14),
                            const Text(_permission, style: _detail),
                            const SizedBox(height: 24),
                            const _Panel(
                                child: Row(children: [
                              Icon(Icons.notifications_none_rounded,
                                  color: _amber),
                              SizedBox(width: 14),
                              Expanded(
                                  child: Text(
                                      "You can check manually, change channels or silence update alerts in Settings.",
                                      style: _detail))
                            ])),
                            if (settings.saveError != null)
                              _InlineError(settings.saveError!),
                            const SizedBox(height: 28),
                            FilledButton(
                                onPressed: settings.saving
                                    ? null
                                    : () => settings.save(
                                        settings.value.copy(automatic: true)),
                                child: const Text("Allow automatic checks")),
                            const SizedBox(height: 8),
                            OutlinedButton(
                                onPressed: settings.saving
                                    ? null
                                    : () => settings.save(
                                        settings.value.copy(automatic: false)),
                                child: const Text("I’ll check manually")),
                            if (settings.saveError != null)
                              TextButton(
                                  onPressed: settings.continueOffline,
                                  child:
                                      const Text("Continue with checks off")),
                          ]))))));
}

class _ReleaseNotice extends StatelessWidget {
  const _ReleaseNotice(this.release);
  final MobileRelease release;
  @override
  Widget build(BuildContext context) {
    final settings = _Scope.of(context).settings;
    return Material(
        color: const Color(0xff362919),
        child: SafeArea(
            bottom: false,
            child: Padding(
                padding: const EdgeInsets.only(left: 16, right: 4),
                child: Row(children: [
                  Expanded(
                      child: Text("LumenSight ${release.version}",
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontWeight: FontWeight.w600))),
                  TextButton(
                      onPressed: () => _notes(context, release),
                      child: const Text("Review")),
                  IconButton(
                      tooltip: "Dismiss update",
                      icon: const Icon(Icons.close_rounded),
                      onPressed: settings.saving
                          ? null
                          : () async {
                              if (!await settings.save(settings.value,
                                      dismiss: true) &&
                                  context.mounted) {
                                _message(context,
                                    "Couldn’t save this choice. Unlock your phone and try again.");
                              }
                            }),
                ]))));
  }
}

void _message(BuildContext context, String message) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));
}

Future<bool> _confirm(
        BuildContext context, String title, String body, String action) async =>
    await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
                scrollable: true,
                title: Text(title),
                content: Text(body),
                actions: [
                  TextButton(
                      onPressed: () => Navigator.pop(context, false),
                      child: const Text("Cancel")),
                  FilledButton(
                      onPressed: () => Navigator.pop(context, true),
                      child: Text(action, textAlign: TextAlign.center)),
                ])) ??
    false;

Future<void> _openLink(BuildContext context, Uri target) async {
  final actions = _Scope.of(context).settings.actions;
  try {
    await actions.open(target);
  } on Object {
    if (!context.mounted) return;
    await showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
                scrollable: true,
                title: const Text("Couldn’t open this link"),
                content: SelectableText(
                    "Copy the address into your browser.\n\n$target"),
                actions: [
                  TextButton(
                      onPressed: () => Navigator.pop(context),
                      child: const Text("Close"))
                ]));
  }
}

void _notes(BuildContext context, [MobileRelease? update]) {
  final version = update?.version ?? runningVersion;
  final channel = channelOf(version);
  final scope = _Scope.of(context);
  Navigator.push<void>(
      context,
      MaterialPageRoute(
          builder: (context) => Scaffold(
              appBar: AppBar(title: const Text("What’s New")),
              body: _SettingsList(children: [
                Text(channel.label.toUpperCase(), style: _eyebrow),
                const SizedBox(height: 6),
                Text("LumenSight $version", style: _title),
                const SizedBox(height: 18),
                SelectableText(update?.notes ?? currentChanges,
                    style: const TextStyle(height: 1.5, fontSize: 16)),
                if (update != null) ...[
                  const SizedBox(height: 24),
                  if (!update.compatible)
                    const _Panel(
                        child: Text(
                            "This build can’t read your preferences or capture journal. Keep your current build and wait for a compatible release."))
                  else ...[
                    const Text(
                        "Your store decides when a build can be installed. Keep this app installed to preserve local data. When returning to Stable, leave testing and wait for an eligible store build.",
                        style: _detail),
                    const SizedBox(height: 12),
                    ListenableBuilder(
                        listenable: scope.mapping,
                        builder: (context, _) {
                          final blocked =
                              scope.mapping.capturing || scope.mapping.syncing;
                          return Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                if (blocked)
                                  const Text(
                                      "Finish the mapping pass and sync before opening the store.",
                                      style: _detail),
                                FilledButton.icon(
                                    onPressed: blocked
                                        ? null
                                        : () =>
                                            _openLink(context, update.store),
                                    icon: const Icon(Icons.open_in_new),
                                    label: Text(switch (update.store.host) {
                                      "testflight.apple.com" =>
                                        "Open TestFlight",
                                      "apps.apple.com" => "Open App Store",
                                      _ => channel == ReleaseChannel.nightly
                                          ? "Join testing on Google Play"
                                          : "Open Google Play",
                                    })),
                              ]);
                        }),
                  ],
                  TextButton(
                      onPressed: () => Navigator.pop(context),
                      child: const Text("Later")),
                ],
              ]))));
}

class _SettingsList extends StatelessWidget {
  const _SettingsList(
      {required this.children, this.alignment = Alignment.center});
  final List<Widget> children;
  final Alignment alignment;
  @override
  Widget build(BuildContext context) => SafeArea(
      top: false,
      child: Align(
          alignment: alignment,
          child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 660),
              child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(18, 8, 18, 42),
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: children)))));
}

class _Section extends StatelessWidget {
  const _Section(this.title, this.children);
  final String title;
  final List<Widget> children;
  @override
  Widget build(BuildContext context) => Padding(
      padding: const EdgeInsets.only(top: 24),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
            padding: const EdgeInsets.only(left: 4, bottom: 9),
            child: Text(title.toUpperCase(), style: _eyebrow)),
        _Panel(
            padding: EdgeInsets.zero,
            child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: children))
      ]));
}

class _SettingsScreen extends StatelessWidget {
  const _SettingsScreen();

  @override
  Widget build(BuildContext context) {
    final scope = _Scope.of(context);
    final controller = scope.controller;
    final s = scope.settings;
    final p = s.value;
    final current = channelOf(runningVersion);
    final selected = p.channel;
    final different = current != selected;
    Widget toggle(String label, String hint, bool value,
            Preferences Function(bool) next) =>
        SwitchListTile.adaptive(
            title: Text(label),
            subtitle: Text(hint, style: _small),
            value: value,
            onChanged: s.saving || s.readFailed
                ? null
                : (enabled) => s.save(next(enabled)));
    return Scaffold(
        appBar: AppBar(title: const Text("Settings & help")),
        body: _SettingsList(children: [
          _Panel(
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                const _Brand(),
                const SizedBox(height: 12),
                Text("Running $runningVersion · ${current.label}",
                    style: _detail),
                if (different)
                  Text("${selected.label} selected · Switch pending",
                      style: const TextStyle(color: _amber)),
                TextButton(
                    onPressed: () => _notes(context),
                    child: const Text("What’s New")),
              ])),
          if (s.saveError != null) ...[
            _InlineError(s.saveError!),
            OutlinedButton(
                onPressed: s.saving ? null : s.retry,
                child: Text(s.readFailed
                    ? "Retry loading settings"
                    : "Retry saving settings"))
          ],
          ListenableBuilder(
              listenable: controller,
              builder: (context, _) {
                if (controller.state != AppSessionState.ready) {
                  return const SizedBox.shrink();
                }
                return _Section("Account", [
                  if (controller.accountClient case final client?)
                    ListTile(
                        leading: const Icon(Icons.person_outline),
                        title: const Text("Manage account"),
                        subtitle: const Text(
                            "Sessions, personal export and deletion",
                            style: _small),
                        trailing: const Icon(Icons.chevron_right),
                        onTap: () => Navigator.push<void>(
                            context,
                            MaterialPageRoute(
                                builder: (_) => _AccountScreen(client)))),
                  ListTile(
                      leading: const Icon(Icons.logout_rounded),
                      title: const Text("Sign out of this phone"),
                      onTap: controller.busy
                          ? null
                          : () async {
                              if (scope.mapping.capturing) {
                                _message(context,
                                    "Finish or cancel the mapping pass before signing out.");
                                return;
                              }
                              await controller.logout();
                              if (context.mounted) {
                                Navigator.popUntil(context, (r) => r.isFirst);
                              }
                            })
                ]);
              }),
          _Section("On this phone", [
            ListTile(
                leading: const Icon(Icons.folder_outlined),
                title: const Text("Saved mapping passes"),
                subtitle: const Text(
                    "Review encrypted captures from all properties.",
                    style: _small),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => _savedPasses(context)),
          ]),
          _Section("Updates", [
            Padding(
                padding: const EdgeInsets.fromLTRB(16, 18, 16, 8),
                child: SegmentedButton<ReleaseChannel>(
                    segments: [
                      for (final c in ReleaseChannel.values)
                        ButtonSegment(value: c, label: Text(c.label))
                    ],
                    selected: {
                      selected
                    },
                    onSelectionChanged: s.saving || s.readFailed
                        ? null
                        : (selected) =>
                            s.save(p.copy(channel: selected.single)))),
            Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Text(
                    selected == ReleaseChannel.nightly
                        ? "Preview builds may be unstable. Review compatibility before switching."
                        : "Recommended for everyday use.",
                    style: _small)),
            toggle("Automatic checks", _permission, p.automatic,
                (b) => p.copy(automatic: b)),
            Padding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (s.checking) ...[
                        const LinearProgressIndicator(),
                        TextButton(
                            onPressed: s.cancelCheck,
                            child: const Text("Cancel check")),
                      ] else
                        OutlinedButton.icon(
                            onPressed: s.saving ? null : () => s.check(),
                            icon: const Icon(Icons.refresh_rounded),
                            label: const Text("Check for updates")),
                      if (s.report != null || s.release?.offered == true)
                        const SizedBox(height: 10),
                      if (s.report != null) Text(s.report!, style: _detail),
                      if (s.release case final update?)
                        if (update.offered)
                          FilledButton(
                              onPressed: () => _notes(context, update),
                              child: Text("Review ${update.version}")),
                    ]))
          ]),
          _Section("In-app alerts", [
            toggle("Update alerts", "Show new releases outside Settings.",
                p.updates, (b) => p.copy(updates: b)),
            toggle("Devices", "Flag cameras and disconnected lights on Home.",
                p.connections, (b) => p.copy(connections: b)),
            toggle(
                "Automation",
                "Flag uncertain counts and light mismatches on Home.",
                p.automation,
                (b) => p.copy(automation: b)),
          ]),
          _Section("Preferences", [
            ListTile(
                leading: const Icon(Icons.copy_rounded),
                title: const Text("Copy preferences"),
                onTap: () async {
                  try {
                    await Clipboard.setData(ClipboardData(text: p.export()));
                    if (context.mounted) {
                      _message(context,
                          "Preferences copied. Keep a copy in a private note or file.");
                    }
                  } on Object {
                    if (context.mounted) {
                      _message(context,
                          "Couldn’t copy. Check clipboard access and retry.");
                    }
                  }
                }),
            ListTile(
                leading: const Icon(Icons.input),
                title: const Text("Import preferences"),
                onTap: s.saving || s.readFailed
                    ? null
                    : () => showDialog<void>(
                        context: context,
                        builder: (_) => const _ImportPreferences())),
            ListTile(
                leading: const Icon(Icons.restore),
                title: const Text("Restore defaults"),
                onTap: s.saving
                    ? null
                    : () async {
                        if (!await _confirm(
                            context,
                            "Restore defaults?",
                            "Switch checks to Stable and manual, and enable alerts. Your account, homes, pairings and captured frames stay in place.",
                            "Restore")) {
                          return;
                        }
                        if (await s.save(const Preferences(), reset: true) &&
                            context.mounted) {
                          _message(context, "Default preferences restored.");
                        }
                      }),
          ]),
          _Section("Help & feedback", [
            for (final item in const [
              (
                "Set up a property",
                "In the desktop editor, open Home controls, sign in and select Properties. Create a property and pair its edge. Refresh the list on this phone."
              ),
              (
                "Map a room",
                "Use Property edge → Pair a phone in the editor. In Map, confirm the address and enter the code. Finish the pass to sync encrypted frames with your edge."
              ),
              (
                "Resume live readings",
                "Check your connection and refresh. Edge offline means the local controller is unreachable. Live updates paused means this phone lost its feed."
              ),
            ])
              ExpansionTile(title: Text(item.$1), children: [
                Padding(
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                    child: Text(item.$2, style: _detail))
              ]),
            for (final name in ["Report a bug", "Suggest an improvement"])
              ListTile(
                  title: Text(name),
                  trailing: const Icon(Icons.open_in_new_rounded, size: 18),
                  onTap: () => _openLink(
                      context,
                      Uri.parse("$project/issues/new")
                          .replace(queryParameters: {
                        "title": "[Mobile] $name",
                        "body":
                            "LumenSight $runningVersion\nDescribe the issue or idea here. Remove account details, pairing codes, addresses and images before posting."
                      }))),
          ]),
          const SizedBox(height: 10),
          const Text(
              "Feedback opens GitHub. Remove private information before posting. Your phone’s store manages installation and removal.",
              style: _small)
        ]));
  }
}

class _ImportPreferences extends StatefulWidget {
  const _ImportPreferences();
  @override
  State<_ImportPreferences> createState() => _ImportPreferencesState();
}

class _ImportPreferencesState extends State<_ImportPreferences> {
  final text = TextEditingController();
  String? error;
  @override
  void dispose() {
    text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final settings = _Scope.of(context).settings;
    return AlertDialog(
        scrollable: true,
        title: const Text("Import preferences"),
        content: Column(mainAxisSize: MainAxisSize.min, children: [
          const Text(
              "Replace your channel and alerts. Automatic checks keep their local setting."),
          const SizedBox(height: 16),
          TextField(
              controller: text,
              maxLength: 8192,
              minLines: 3,
              maxLines: 7,
              autocorrect: false,
              enableSuggestions: false,
              decoration:
                  const InputDecoration(labelText: "Paste preferences")),
          if (error != null) _InlineError(error!),
        ]),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text("Cancel")),
          FilledButton(
              onPressed: settings.saving
                  ? null
                  : () async {
                      try {
                        if (await settings.import(text.text)) {
                          if (context.mounted) Navigator.pop(context);
                        } else if (mounted) {
                          setState(() => error = settings.saveError);
                        }
                      } on FormatException {
                        setState(() => error =
                            "Check the copied preferences and try again.");
                      }
                    },
              child: const Text("Import")),
        ]);
  }
}
