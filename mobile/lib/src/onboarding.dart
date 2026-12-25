part of "app.dart";

class _LoadingScreen extends StatelessWidget {
  const _LoadingScreen();

  @override
  Widget build(BuildContext context) => const Scaffold(
        body: Center(
            child: Column(mainAxisSize: MainAxisSize.min, children: [
          _Brand(),
          SizedBox(height: 24),
          SizedBox(width: 160, child: LinearProgressIndicator()),
        ])),
      );
}

class _AccountPage extends StatelessWidget {
  const _AccountPage({required this.children, this.illustrated = false});
  final List<Widget> children;
  final bool illustrated;

  @override
  Widget build(BuildContext context) => Scaffold(
        backgroundColor: const Color(0xff09090b),
        body: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 26),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 410),
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      const Center(child: _Brand()),
                      if (illustrated &&
                          MediaQuery.sizeOf(context).height >= 670)
                        Padding(
                          padding: const EdgeInsets.only(top: 22, bottom: 24),
                          child: Image.asset(
                            "assets/apartment.webp",
                            height: (MediaQuery.sizeOf(context).height * .26)
                                .clamp(156.0, 244.0),
                            fit: BoxFit.contain,
                            excludeFromSemantics: true,
                            cacheWidth: 950,
                          ),
                        )
                      else
                        const SizedBox(height: 36),
                      ...children,
                      const SizedBox(height: 10),
                      TextButton.icon(
                          onPressed: () => _settings(context),
                          icon: const Icon(Icons.settings_outlined, size: 19),
                          label: const Text("Settings & help")),
                    ]),
              ),
            ),
          ),
        ),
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
  var _obscure = true;
  String? _validation;

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final busy = widget.controller.busy;
    final error = _validation ?? widget.controller.error;
    return _AccountPage(illustrated: true, children: [
      const Text("Sign in", style: _title),
      const SizedBox(height: 22),
      AutofillGroup(
        child: Column(children: [
          TextField(
            key: const Key("email"),
            controller: _email,
            keyboardType: TextInputType.emailAddress,
            textInputAction: TextInputAction.next,
            autocorrect: false,
            autofillHints: const [AutofillHints.email],
            decoration: const InputDecoration(
                labelText: "Email",
                prefixIcon: Icon(Icons.mail_outline_rounded, size: 21)),
          ),
          const SizedBox(height: 14),
          TextField(
            key: const Key("password"),
            controller: _password,
            obscureText: _obscure,
            enableSuggestions: false,
            autocorrect: false,
            autofillHints: const [AutofillHints.password],
            onSubmitted: (_) => _submit(),
            decoration: InputDecoration(
              labelText: "Password",
              prefixIcon: const Icon(Icons.lock_outline_rounded, size: 21),
              suffixIcon: IconButton(
                tooltip: _obscure ? "Show password" : "Hide password",
                onPressed: () => setState(() => _obscure = !_obscure),
                icon: Icon(
                    _obscure
                        ? Icons.visibility_outlined
                        : Icons.visibility_off_outlined,
                    size: 21),
              ),
            ),
          ),
        ]),
      ),
      if (error != null) _InlineError(error),
      const SizedBox(height: 22),
      FilledButton.icon(
        key: const Key("sign-in"),
        onPressed: busy ? null : _submit,
        iconAlignment: IconAlignment.end,
        icon: const Icon(Icons.arrow_forward_rounded, size: 19),
        label: Text(busy ? "SIGNING IN…" : "SIGN IN"),
      ),
      const SizedBox(height: 20),
      const Text(
        "Credentials are protected by the device Keychain or Android Keystore.",
        textAlign: TextAlign.center,
        style: _small,
      ),
    ]);
  }

  void _submit() {
    if (widget.controller.busy) return;
    final incomplete = _email.text.trim().isEmpty || _password.text.isEmpty;
    setState(() =>
        _validation = incomplete ? "Enter your email and password." : null);
    if (!incomplete) widget.controller.login(_email.text, _password.text);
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
  Widget build(BuildContext context) => _AccountPage(children: [
        const Text("Two-factor verification", style: _title),
        const SizedBox(height: 10),
        const Text("Enter the six-digit code from your authenticator.",
            style: _detail),
        const SizedBox(height: 22),
        TextField(
          key: const Key("totp-code"),
          controller: _code,
          keyboardType: TextInputType.number,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
          autofillHints: const [AutofillHints.oneTimeCode],
          maxLength: 6,
          textAlign: TextAlign.center,
          style: const TextStyle(
              fontWeight: FontWeight.w700, letterSpacing: 6, fontSize: 22),
          onSubmitted: (_) => _submit(),
          onChanged: (_) => setState(() {}),
          decoration:
              const InputDecoration(labelText: "TOTP code", counterText: ""),
        ),
        if (widget.controller.error != null)
          _InlineError(widget.controller.error!),
        const SizedBox(height: 20),
        FilledButton(
          key: const Key("verify-totp"),
          onPressed:
              widget.controller.busy || _code.text.length != 6 ? null : _submit,
          child: const Text("Verify code"),
        ),
        TextButton(
            onPressed:
                widget.controller.busy ? null : widget.controller.restartLogin,
            child: const Text("Back to sign in")),
      ]);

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
          toolbarHeight: 72,
          titleSpacing: 20,
          title: const _Brand(),
          actions: [
            const _SettingsButton(),
            IconButton(
              tooltip: "Refresh properties",
              onPressed: controller.busy ? null : controller.refreshHomes,
              icon: const Icon(Icons.refresh_rounded),
            ),
            const SizedBox(width: 8),
          ],
        ),
        body: SafeArea(
            top: false,
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 680),
                child: RefreshIndicator(
                  onRefresh: controller.refreshHomes,
                  child: ListView.builder(
                    padding: const EdgeInsets.all(20),
                    physics: const AlwaysScrollableScrollPhysics(),
                    itemCount: controller.homes.length + 1,
                    itemBuilder: (context, index) {
                      if (index == 0) {
                        return Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const Text("Your properties", style: _title),
                              const SizedBox(height: 8),
                              if (controller.homes.isNotEmpty)
                                const Text(
                                    "Choose a property to view its live status.",
                                    style: _detail),
                              if (controller.error != null)
                                _InlineError(controller.error!),
                              if (controller.busy)
                                const LinearProgressIndicator(),
                              if (controller.offline && !controller.busy)
                                OutlinedButton.icon(
                                    onPressed: controller.refreshHomes,
                                    icon: const Icon(Icons.refresh),
                                    label: const Text("Retry connection")),
                              if (controller.homes.isEmpty &&
                                  !controller.busy &&
                                  controller.error == null)
                                const _EmptyState(
                                  icon: Icons.home_work_outlined,
                                  title: "No properties are available.",
                                  detail:
                                      "In the desktop editor, open Home controls and choose Properties. Create a property and pair its edge, then refresh this list.",
                                ),
                              const SizedBox(height: 24),
                            ]);
                      }
                      final home = controller.homes[index - 1];
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: _Panel(
                          key: Key("home-${home.id}"),
                          onTap: controller.busy
                              ? null
                              : () => controller.selectHome(home),
                          child: Row(children: [
                            const _Glyph(Icons.home_outlined, size: 52),
                            const SizedBox(width: 16),
                            Expanded(
                                child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                  Text(home.name, style: _heading),
                                  const SizedBox(height: 6),
                                  Text(
                                      "${_label(home.lifecycle.name)} · ${_label(home.role.name)}",
                                      style: _detail),
                                  const SizedBox(height: 10),
                                  _Status(
                                      home.edgeOnline
                                          ? "Edge online"
                                          : "Edge offline",
                                      color: home.edgeOnline ? _green : _coral),
                                ])),
                            const Icon(Icons.chevron_right, color: _muted),
                          ]),
                        ),
                      );
                    },
                  ),
                ),
              ),
            )),
      );
}
