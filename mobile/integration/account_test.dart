import "dart:convert";
import "dart:io";

import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/api_client.dart";
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/secure_store.dart";

void main() {
  test(
      "phone login, session revocation, export and deletion against the control plane",
      () async {
    final server =
        await Process.start("node", ["integration/account_server.mjs"]);
    final errors = server.stderr.drain<void>();
    addTearDown(() async {
      await server.stdin.close();
      expect(
          await server.exitCode.timeout(const Duration(seconds: 12),
              onTimeout: () {
            server.kill();
            return -1;
          }),
          0);
      await errors;
    });
    final response = await utf8.decoder
        .bind(server.stdout)
        .transform(const LineSplitter())
        .first;
    final fixture = decodeObject(response);
    final endpoint = Uri.parse(fixture["endpoint"]! as String);
    expect(endpoint.host, "127.0.0.1");
    final storage = MemorySecureCredentialStore({"saved": "intact"});
    final api = HttpLumenApiClient(endpoint: endpoint, credentials: storage);
    const password = "correct horse battery staple";
    final step = await api.login("owner@example.test", password);
    expect(step.requiresTotp, isTrue);
    await api.verifyTotp(step.challengeId!, fixture["code"]! as String);
    final account = await api.account();
    expect(account.sessions.singleWhere((s) => s.current).client, "mobile");
    expect(account.memberships.single.name, "Test Household");
    final other = account.sessions.singleWhere((s) => !s.current);
    await api.revoke(other.id);
    final current = await api.account();
    expect(current.sessions, hasLength(1));
    final exported = await current.export(api, (_) => true);
    expect(decodeObject(exported!)["activity"], isNotEmpty);
    expect(exported, isNot(contains(current.review)));
    expect(exported, isNot(contains(current.sessions.single.id)));
    await expectLater(
        api.deleteAccount(current, "wrong", fixture["recovery"]! as String),
        throwsA(isA<LumenApiException>()
            .having((e) => e.statusCode, "status", 403)
            .having((e) => e.message, "message", contains("authenticator"))));
    expect(await api.restoreSession(), isTrue);
    await api.deleteAccount(current, password, fixture["recovery"]! as String);
    expect(await api.restoreSession(), isFalse);
    expect(await storage.read("saved"), "intact");
  }, timeout: const Timeout(Duration(minutes: 2)));
}
