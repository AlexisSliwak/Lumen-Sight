part of "capture_app_test.dart";

final _stable = MobileRelease(
    version: "1.0.0",
    notes: "New controls for lights",
    store: Uri.parse(
        "https://play.google.com/store/apps/details?id=dev.lumensight.mobile"),
    compatible: true);

class _PhoneReleases implements ReleaseSource {
  final calls = <ReleaseChannel>[];
  MobileRelease? offer;
  Completer<MobileRelease?>? pending;
  int cancels = 0;
  @override
  Future<MobileRelease?> check(ReleaseChannel channel) async {
    calls.add(channel);
    if (pending != null) return pending!.future;
    return offer;
  }

  @override
  void cancel() {
    cancels++;
  }
}

class _Actions extends PhoneActions {
  final opened = <Uri>[];
  String? file;
  @override
  Future<void> open(Uri link) async {
    opened.add(link);
  }

  @override
  Future<bool> exportAccount(String json) async {
    file = json;
    return true;
  }
}

class _AccountApi extends _FakeApi implements AccountClient {
  _AccountApi() : super(authenticated: true);
  bool revoked = false;
  bool deleted = false;
  bool blocked = false;
  bool failProof = false;
  Completer<JsonMap>? pending;
  @override
  Future<Account> account() async => Account.parse({
        "email": "someone@example.test",
        "id": "person",
        "created_at": "2026-02-12T09:00:00Z",
        "review": "private-proof",
        "households": [
          {
            "id": "h",
            "name": "North Household",
            "role": "owner",
            "outcome": blocked ? "release" : "remove",
            "properties": [
              {"id": "p", "name": "Lake House", "paired": blocked}
            ]
          }
        ],
        "sessions": [
          for (final current in [true, if (!revoked) false])
            {
              "current": current,
              "id": current ? "local-id" : "remote-id",
              "client": current ? "mobile" : "desktop",
              "created_at": "2026-02-12T09:00:00Z",
              "expires_at": "2027-02-12T09:00:00Z",
              "token": "secret"
            }
        ],
      });
  @override
  Future<JsonMap> activity(String? before) async {
    if (pending != null) return pending!.future;
    return {
      "id": "person",
      "review": "private-proof",
      "before": before == null ? "next" : null,
      "activity": [
        {
          "occurred_at": "2026-02-12T09:00:00Z",
          "action": before == null ? "login" : "export",
          "home_id": null,
          "password": "secret"
        }
      ]
    };
  }

  @override
  Future<void> revoke(String id) async {
    expect(id, "remote-id");
    revoked = true;
  }

  @override
  Future<void> deleteAccount(
      Account current, String password, String code) async {
    expect(current.review, "private-proof");
    expect(password, "my password");
    if (failProof) {
      throw const LumenApiException("Check your authenticator code.",
          statusCode: 403);
    }
    expect(code, "123456");
    deleted = true;
  }
}

class _OfflineApi extends _FakeApi {
  _OfflineApi() : super(authenticated: true);
  bool online = false;
  int mutations = 0;
  int reads = 0;
  bool lostResponse = false;
  bool failReads = false;
  @override
  Future<List<HomeSummary>> listHomes() async {
    if (!online) throw const SocketException("private network");
    return [home];
  }

  @override
  Future<HomeRuntimeSnapshot> getHomeRuntime(String homeId) async {
    reads++;
    if (failReads) throw const SocketException("private network");
    return snapshot;
  }

  @override
  Future<void> reconcileOccupancy(
      String homeId, String sectionId, int count) async {
    mutations++;
    people = count;
    if (lostResponse) throw const SocketException("No reply");
  }
}

Future<void> _tap(WidgetTester tester, Finder what) async {
  await tester.ensureVisible(what);
  await tester.pumpAndSettle();
  await tester.tap(what);
  await tester.pumpAndSettle();
}

void _phoneFlows() {
  testWidgets(
      "consent persists, update checks follow channel, reset leaves session data",
      (tester) async {
    final api = _FakeApi(authenticated: false);
    final store = MemorySecureCredentialStore({"capture": "local"});
    final releases = _PhoneReleases();
    final actions = _Actions();
    Future<void> start() async {
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(_testApp(
          api: api,
          credentials: store,
          fresh: true,
          releases: releases,
          actions: actions));
      await tester.pumpAndSettle();
    }

    await start();
    expect(releases.calls, isEmpty);
    await _tap(tester, find.text("I’ll check manually"));
    await start();
    await tester.pump(const Duration(days: 2));
    expect(releases.calls, isEmpty);
    expect(find.text("SIGN IN"), findsOneWidget);
    await _tap(tester, find.text("Settings & help"));
    await _tap(tester, find.text("What’s New"));
    expect(find.text(currentChanges), findsOneWidget);
    await tester.pageBack();
    await tester.pumpAndSettle();
    await _tap(tester, find.text("Nightly"));
    expect(find.textContaining("Switch pending"), findsOneWidget);
    expect(releases.calls, isEmpty);
    await _tap(tester, find.text("Check for updates"));
    expect(releases.calls, [ReleaseChannel.nightly]);
    await _tap(tester, find.text("Report a bug"));
    await _tap(tester, find.text("Suggest an improvement"));
    expect(actions.opened.map((uri) => uri.path),
        everyElement("/AlexisSliwak/Lumen-Sight/issues/new"));
    expect(actions.opened.map((uri) => uri.queryParameters["title"]).toSet(),
        hasLength(2));
    await _tap(tester, find.text("Restore defaults"));
    await _tap(tester, find.text("Restore"));
    expect(await store.read("capture"), "local");
    expect(find.textContaining("Switch pending"), findsNothing);
    await _tap(tester, find.text("Check for updates"));
    expect(releases.calls.last, ReleaseChannel.stable);
  });

  testWidgets(
      "automatic update arrives during typing, can be dismissed, muted and withdrawn",
      (tester) async {
    final api = _FakeApi(authenticated: false);
    final store = MemorySecureCredentialStore();
    final releases = _PhoneReleases();
    final actions = _Actions();
    Future<void> start() async {
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(_testApp(
          api: api,
          credentials: store,
          fresh: true,
          releases: releases,
          actions: actions));
      await tester.pumpAndSettle();
    }

    await start();
    await _tap(tester, find.text("Allow automatic checks"));
    expect(releases.calls, hasLength(1));
    await start();
    expect(releases.calls, hasLength(2));
    final email = find.byKey(const Key("email"));
    await tester.enterText(email, "in progress");
    final control = tester.widget<TextField>(email).controller!;
    final focus = FocusManager.instance.primaryFocus;
    final selection = control.selection;
    releases.offer = _stable;
    await tester.pump(AppSettings.interval);
    await tester.pumpAndSettle();
    expect(find.text("Review"), findsOneWidget);
    expect(FocusManager.instance.primaryFocus, same(focus));
    expect(control.selection, selection);
    expect(control.text, "in progress");
    await _tap(tester, find.text("Review"));
    expect(find.text(_stable.notes), findsOneWidget);
    await _tap(tester, find.text("Open Google Play"));
    expect(actions.opened.single, _stable.store);
    await _tap(tester, find.text("Later"));
    await _tap(tester, find.byTooltip("Dismiss update"));
    await start();
    expect(find.text("Review"), findsNothing);
    await _tap(tester, find.text("Settings & help"));
    expect(find.text("Review 1.0.0"), findsOneWidget);
    await _tap(tester, find.text("Update alerts"));
    await tester.pageBack();
    await tester.pumpAndSettle();
    releases.offer = MobileRelease(
        version: "2.0.0",
        store: _stable.store,
        notes: "Next",
        compatible: false);
    final count = releases.calls.length;
    await tester.pump(AppSettings.interval);
    await tester.pumpAndSettle();
    expect(releases.calls, hasLength(count + 1));
    expect(find.text("Review"), findsNothing);
    await _tap(tester, find.text("Settings & help"));
    await _tap(tester, find.text("Review 2.0.0"));
    expect(find.textContaining("can’t read"), findsOneWidget);
    expect(find.text("Open Google Play"), findsNothing);
    await _tap(tester, find.text("Later"));
    await _tap(tester, find.text("Automatic checks"));
    final before = releases.calls.length;
    await start();
    await tester.pump(const Duration(days: 3));
    expect(releases.calls, hasLength(before));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
      "export and session management, guarded deletion and preserving a rejected proof",
      (tester) async {
    final api = _AccountApi();
    final actions = _Actions();
    await tester.pumpWidget(_testApp(api: api, actions: actions));
    await tester.pumpAndSettle();
    await _tap(tester, find.byTooltip("Settings & help"));
    await _tap(tester, find.text("Manage account"));
    expect(find.text("This phone"), findsOneWidget);
    expect(find.text("Sign out device"), findsOneWidget);
    await _tap(tester, find.text("Export personal data"));
    await _tap(tester, find.text("Export"));
    final file = decodeObject(actions.file!);
    expect(file["format"], "lumensight-account-v1");
    expect(file["activity"], hasLength(2));
    for (final secret in ["local-id", "remote-id", "secret", "private-proof"]) {
      expect(actions.file, isNot(contains(secret)));
    }
    await _tap(tester, find.text("Sign out device"));
    await _tap(tester, find.text("Sign out"));
    expect(api.revoked, isTrue);
    expect(find.text("Sign out device"), findsNothing);
    api.blocked = true;
    await _tap(tester, find.byTooltip("Refresh account"));
    await _tap(tester, find.text("Review account deletion"));
    expect(find.textContaining("Release the paired edge"), findsOneWidget);
    expect(find.text("Delete account"), findsNothing);
    api.blocked = false;
    await _tap(tester, find.byTooltip("Refresh account"));
    if (find.text("Review account deletion").evaluate().isNotEmpty) {
      await _tap(tester, find.text("Review account deletion"));
    }
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), "someone@example.test");
    await tester.enterText(fields.at(1), "my password");
    await tester.enterText(fields.at(2), "123456");
    await _tap(tester, find.text("Delete account"));
    expect(find.textContaining("North Household · Lake House"), findsOneWidget);
    await _tap(tester, find.text("Cancel"));
    expect(api.deleted, isFalse);
    api.failProof = true;
    await _tap(tester, find.text("Delete account"));
    await _tap(tester, find.text("Delete permanently"));
    expect(find.text("Check your authenticator code."), findsOneWidget);
    expect(
        tester.widget<TextField>(fields.at(1)).controller!.text, "my password");
    api.failProof = false;
    await _tap(tester, find.text("Delete account"));
    await _tap(tester, find.text("Delete permanently"));
    expect(api.deleted, isTrue);
    expect(find.text("SIGN IN"), findsOneWidget);
  });

  testWidgets(
      "deletion warns about every saved pass and signed-out discard is explicit",
      (tester) async {
    final root = Directory.systemTemp.createTempSync("lumen-saved-pass-");
    addTearDown(() => root.deleteSync(recursive: true));
    final api = _AccountApi();
    await tester.pumpWidget(_testApp(
        api: api,
        capturePlatform: _ReadyCamera(root.path),
        credentials:
            MemorySecureCredentialStore({"lumen_selected_home_id": "home-1"})));
    await tester.pumpAndSettle();
    final mapping = tester
        .widgetList<ListenableBuilder>(find.byType(ListenableBuilder))
        .map((widget) => widget.listenable)
        .whereType<MappingController>()
        .single;
    await tester.runAsync(() async {
      await mapping.initialize();
      final journal = mapping.spool!;
      for (final id in ["home-1", "unavailable-home"]) {
        await journal.startPass(id, captureId: id);
        await journal.appendFrame(
            captureId: id,
            frameId: "frame-$id",
            sequence: 0,
            payload: Uint8List.fromList([1, 2, 3]),
            metadata: const {});
      }
      await journal.interrupt("home-1");
      await journal.finishPass("unavailable-home");
    });
    await tester.pumpAndSettle();
    await _tap(tester, find.byTooltip("Settings & help"));
    await _tap(tester, find.text("Manage account"));
    await _tap(tester, find.text("Review account deletion"));
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), "someone@example.test");
    await tester.enterText(fields.at(1), "my password");
    await tester.enterText(fields.at(2), "123456");
    await _tap(tester, find.text("Delete account"));
    expect(find.textContaining("2 saved mapping passes"), findsOneWidget);
    await _tap(tester, find.text("Cancel"));
    expect(api.deleted, isFalse);
    expect(mapping.spool!.pendingFrameCount, 2);
    await _tap(tester, find.text("Delete account"));
    await _tap(tester, find.text("Keep passes and delete account"));
    expect(api.deleted, isTrue);
    expect(mapping.spool!.pendingFrameCount, 2);
    await _tap(tester, find.text("Settings & help"));
    await _tap(tester, find.text("Saved mapping passes"));
    expect(find.textContaining("unavailable-home"), findsNothing);
    expect(find.textContaining("Interrupted"), findsOneWidget);
    expect(find.textContaining("Finished"), findsOneWidget);
    await _tap(tester, find.text("Discard from phone").last);
    await _tap(tester, find.text("Cancel"));
    expect(mapping.spool!.pendingFrameCount, 2);
    await _tap(tester, find.text("Discard from phone").last);
    await _tap(tester, find.text("Discard pass"));
    // Alternate real file I/O with the test binding's frame callbacks.
    for (var i = 0; mapping.stopping && i < 200; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.pump();
    }
    expect(mapping.stopping, isFalse);
    await tester.pumpAndSettle();
    expect(mapping.spool!.passes.single.homeId, "home-1");
    expect(mapping.spool!.pendingFrameCount, 1);
    expect(find.textContaining("Finished"), findsNothing);
  });

  testWidgets(
      "offline launch keeps the selected property and allows safe refresh",
      (tester) async {
    final api = _OfflineApi();
    await _openHome(tester, api);
    expect(find.text("Retry connection"), findsOneWidget);
    expect(find.text("SIGN IN"), findsNothing);
    api.online = true;
    await _tap(tester, find.text("Retry connection"));
    expect(find.text("Cedar House"), findsOneWidget);
    api.runtimeEvents.addError(const SocketException("private network"));
    await tester.pumpAndSettle();
    expect(find.text("Live updates paused"), findsOneWidget);
    expect(find.textContaining("private network"), findsNothing);
    await _tap(tester, find.byTooltip("Refresh live state"));
    expect(find.text("Live updates paused"), findsNothing);
    api.runtimeEvents
        .addError(const LumenApiException("Expired", statusCode: 401));
    await tester.pumpAndSettle();
    expect(find.text("SIGN IN"), findsOneWidget);
  });

  test("ambiguous physical writes are checked, never blindly repeated",
      () async {
    final api = _OfflineApi()
      ..online = true
      ..lostResponse = true;
    final store =
        MemorySecureCredentialStore({"lumen_selected_home_id": "home-1"});
    final controller = AppController(api: api, credentials: store);
    addTearDown(controller.dispose);
    await controller.initialize();
    final section = api.snapshot.sections.single;
    await controller.reconcileOccupancy(section, 3);
    expect([api.mutations, api.reads], [1, 2]);
    expect(controller.runtime!.sections.single.count, 3);
    expect(controller.error, isNull);
    api.failReads = true;
    await controller.reconcileOccupancy(section, 4);
    expect(controller.needsRefresh, isTrue);
    await controller.reconcileOccupancy(section, 4);
    expect(api.mutations, 2);
    api.failReads = false;
    await controller.refreshRuntime();
    expect(controller.needsRefresh, isFalse);
    expect(controller.runtime!.sections.single.count, 4);
  });
}
