import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/app.dart";
import "package:material_ui/material_ui.dart";

void main() {
  test("app library is loadable", () {
    expect(LumenApp, isNotNull);
  });

  testWidgets("flutter can pump a material app", (tester) async {
    await tester.pumpWidget(const MaterialApp(home: Text("ok")));
    expect(find.text("ok"), findsOneWidget);
  });
}
