import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/main.dart";

void main() {
  testWidgets("shows capture, quality, and offline controls", (tester) async {
    await tester.pumpWidget(const CaptureApp());
    expect(find.text("LIGHT ENGINE"), findsOneWidget);
    expect(find.text("START WALKTHROUGH"), findsOneWidget);
    expect(find.text("OVERLAP"), findsOneWidget);
    expect(find.text("UPLOADED"), findsOneWidget);
  });
}
