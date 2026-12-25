part of "app.dart";

class _AccountScreen extends StatefulWidget {
  const _AccountScreen(this.api);
  final AccountClient api;
  @override
  State<_AccountScreen> createState() => _AccountScreenState();
}

class _AccountScreenState extends State<_AccountScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _code = TextEditingController();
  Account? _account;
  String? _task;
  String? _error;
  int _operation = 0;
  bool _exporting = false;
  bool _review = false;
  bool _mustRefresh = false;
  bool get _busy => _task != null;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _refresh();
    });
  }

  @override
  void dispose() {
    _operation++;
    _email.dispose();
    _password.dispose();
    _code.dispose();
    super.dispose();
  }

  void _clearProof() {
    _email.clear();
    _password.clear();
    _code.clear();
    _review = false;
  }

  Future<void> _run(String label, Future<void> Function(int) action,
      {bool changed = false}) async {
    if (_busy) return;
    final operation = ++_operation;
    final controller = _Scope.of(context).controller;
    setState(() {
      _task = label;
      _error = null;
    });
    try {
      await action(operation);
    } on Object catch (error) {
      if (!mounted || operation != _operation) return;
      if (error is LumenApiException && error.statusCode == 401) {
        await controller.sessionEnded(
            "Your session ended. Sign in again to verify your account.");
        if (mounted) Navigator.popUntil(context, (route) => route.isFirst);
        return;
      }
      final uncertain = changed &&
          (error is! LumenApiException ||
              (error.statusCode ?? 500) >= 500 ||
              error.statusCode == 409 ||
              error.statusCode == 404);
      _mustRefresh = _mustRefresh || uncertain;
      _error = uncertain
          ? "Refresh the account to check what changed before trying again. ${userMessage(error)}"
          : error is PlatformException
              ? "The file couldn’t be saved. Choose a writable location and try again."
              : userMessage(error);
    } finally {
      if (mounted && operation == _operation) {
        setState(() {
          _task = null;
          _exporting = false;
        });
      }
    }
  }

  Future<void> _refresh() => _run("Checking account", (operation) async {
        final updated = await widget.api.account();
        if (!mounted || operation != _operation) return;
        if (_account?.review != updated.review) _clearProof();
        _account = updated;
        _mustRefresh = false;
      });

  Future<void> _end(ActiveSession session) async {
    if (!await _confirm(
            context,
            "Sign out device?",
            "End this ${session.client} session from ${_date(session.created)}? The device will need to sign in again.",
            "Sign out") ||
        !mounted) {
      return;
    }
    await _run("Signing out device", (operation) async {
      await widget.api.revoke(session.id);
      final updated = await widget.api.account();
      if (!mounted || operation != _operation) return;
      _account = updated;
      if (updated.sessions.any((s) => s.id == session.id)) {
        throw const FormatException();
      }
      _message(context, "Device signed out.");
    }, changed: true);
  }

  Future<void> _export(Account account) async {
    if (!await _confirm(
            context,
            "Save personal data?",
            "Includes email, memberships, session dates and activity. Choose a private location for this JSON file.",
            "Export") ||
        !mounted) {
      return;
    }
    final actions = _Scope.of(context).settings.actions;
    await _run("Preparing personal data", (operation) async {
      _exporting = true;
      final json = await account.export(widget.api, (count) {
        if (!mounted || operation != _operation) return false;
        setState(() => _task = "Collecting activity · $count entries");
        return true;
      });
      if (json == null || !mounted || operation != _operation) return;
      setState(() {
        _exporting = false;
        _task = "Choose a file location";
      });
      final saved = await actions.exportAccount(json);
      if (mounted) {
        _message(context, saved ? "Personal data saved." : "Export cancelled.");
      }
    });
  }

  Future<void> _delete(Account account) async {
    if (_email.text.trim().toLowerCase() != account.email.toLowerCase() ||
        _password.text.isEmpty ||
        _code.text.trim().isEmpty) {
      setState(() => _error =
          "Enter your account email, password and authenticator or recovery code.");
      return;
    }
    final scope = _Scope.of(context);
    final mapping = scope.mapping;
    if (mapping.busy) {
      setState(() => _error =
          "Finish mapping or pause uploads before deleting your account.");
      return;
    }
    final operation = ++_operation;
    setState(() => _task = "Checking saved passes");
    var notice = "";
    try {
      await mapping.loadSavedPasses();
    } on Object {
      notice =
          "Couldn’t check saved passes. Encrypted files will stay on this phone. Cancel to review them in Settings.\n\n";
    } finally {
      if (mounted && operation == _operation) setState(() => _task = null);
    }
    if (!mounted || operation != _operation) return;
    final count = mapping.savedPasses.length;
    if (count > 0) {
      final label =
          count == 1 ? "1 saved mapping pass" : "$count saved mapping passes";
      notice =
          "This phone will keep $label. You may lose upload access. Cancel to review them first.\n\n";
    }
    final removed = account.memberships
        .where((h) => h.impact == Impact.remove)
        .map((h) => [h.name, ...h.properties.map((p) => p.name)].join(" · "))
        .join("\n");
    if (!await _confirm(
            context,
            "Delete account?",
            "${notice}Permanently delete ${account.email} and sign out all sessions? This cannot be undone."
                "${removed.isEmpty ? "" : "\n\nAlso delete\n$removed"}",
            count == 0
                ? "Delete permanently"
                : "Keep passes and delete account") ||
        !mounted) {
      return;
    }
    if (mapping.busy || mapping.savedPasses.length != count) {
      setState(() =>
          _error = "Mapping changed. Review the saved passes before deleting.");
      return;
    }
    await _run("Deleting account", (operation) async {
      await widget.api
          .deleteAccount(account, _password.text, _code.text.trim());
      await scope.controller.sessionEnded();
      if (!mounted) return;
      _clearProof();
      _message(context, "Account deleted.");
      Navigator.popUntil(context, (route) => route.isFirst);
    }, changed: true);
  }

  String _date(String value) =>
      DateTime.parse(value).toLocal().toString().split(".").first;

  @override
  Widget build(BuildContext context) {
    final controller = _Scope.of(context).controller;
    final disabled = _busy || _mustRefresh;
    return ListenableBuilder(
        listenable: controller,
        builder: (context, _) {
          if (controller.state != AppSessionState.ready) {
            return Scaffold(
                appBar: AppBar(title: const Text("Account")),
                body: Center(
                    child: TextButton(
                        onPressed: () => Navigator.popUntil(
                            context, (route) => route.isFirst),
                        child: const Text("Return to sign in"))));
          }
          return Scaffold(
              appBar: AppBar(title: const Text("Account"), actions: [
                IconButton(
                    onPressed: _busy ? null : _refresh,
                    tooltip: "Refresh account",
                    icon: const Icon(Icons.refresh_rounded)),
              ]),
              body: Column(children: [
                if (_task case final task?) ...[
                  const LinearProgressIndicator(),
                  Padding(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 18, vertical: 6),
                      child: Row(children: [
                        Expanded(child: Text(task, style: _detail)),
                        if (_exporting)
                          TextButton(
                              onPressed: () {
                                setState(() {
                                  _operation++;
                                  _task = null;
                                  _exporting = false;
                                });
                                _message(context, "Export cancelled.");
                              },
                              child: const Text("Cancel export"))
                      ])),
                ],
                if (_error case final error?)
                  Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 18, vertical: 4),
                      constraints: BoxConstraints(
                          maxHeight: MediaQuery.sizeOf(context).height * .22),
                      child: SingleChildScrollView(
                          child: Column(children: [
                        _InlineError(error),
                        if (_mustRefresh || _account == null)
                          TextButton(
                              onPressed: _busy ? null : _refresh,
                              child: const Text("Refresh account")),
                      ]))),
                Expanded(
                    child: _SettingsList(children: [
                  if (_account case final account?) ...[
                    Text(account.email, style: _heading),
                    const SizedBox(height: 6),
                    Text("Member since ${_date(account.created)}",
                        style: _detail),
                    const SizedBox(height: 14),
                    OutlinedButton.icon(
                        onPressed: disabled ? null : () => _export(account),
                        icon: const Icon(Icons.file_download_outlined),
                        label: const Text("Export personal data")),
                    _Section("Active sessions", [
                      for (final session in account.sessions)
                        ListTile(
                            title: Text(session.current
                                ? "This phone"
                                : _label(session.client)),
                            subtitle: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                      "Signed in ${_date(session.created)}\nExpires ${_date(session.expires)}",
                                      style: _small),
                                  if (!session.current)
                                    TextButton(
                                        onPressed: disabled
                                            ? null
                                            : () => _end(session),
                                        child: const Text("Sign out device"))
                                ])),
                    ]),
                    const SizedBox(height: 8),
                    const Text(
                        "Device types are reported by each app. Times are local.",
                        style: _small),
                    if (!_review)
                      TextButton(
                          onPressed: disabled
                              ? null
                              : () => setState(() => _review = true),
                          child: const Text("Review account deletion",
                              style: TextStyle(color: _coral)))
                    else ...[
                      _Section("Review deletion", [
                        const Padding(
                            padding: EdgeInsets.all(16),
                            child: Text(
                                "Account access and all sign-ins will end. Saved local projects and files remain on your devices.")),
                        TextButton(
                            onPressed:
                                disabled ? null : () => _savedPasses(context),
                            child: const Text("Review saved passes")),
                        for (final m in account.memberships)
                          ListTile(
                              title: Text("${m.name} · ${_label(m.role)}"),
                              subtitle: Text(
                                  [
                                    for (final p in m.properties) p.name,
                                    m.description
                                  ].join("\n"),
                                  style: _small))
                      ]),
                      if (account.blocked)
                        const Padding(
                            padding: EdgeInsets.only(top: 14),
                            child: Text(
                                "In the desktop editor, open Home controls. Use Account to invite an Owner or Property edge to release a pairing. Refresh here when complete.",
                                style: _detail))
                      else ...[
                        for (final field in [
                          (_email, "Account email"),
                          (_password, "Password"),
                          (_code, "Authenticator or recovery code")
                        ])
                          Padding(
                              padding: const EdgeInsets.only(top: 12),
                              child: TextField(
                                  controller: field.$1,
                                  obscureText: field.$1 != _email,
                                  autocorrect: false,
                                  enableSuggestions: false,
                                  enabled: !disabled,
                                  decoration:
                                      InputDecoration(labelText: field.$2))),
                        const SizedBox(height: 12),
                        FilledButton(
                            style:
                                FilledButton.styleFrom(backgroundColor: _coral),
                            onPressed: disabled ? null : () => _delete(account),
                            child: const Text("Delete account")),
                      ],
                      TextButton(
                          onPressed: _busy ? null : () => setState(_clearProof),
                          child: const Text("Keep account"))
                    ],
                  ],
                ]))
              ]));
        });
  }
}
