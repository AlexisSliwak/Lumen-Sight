import "dart:math" as math;
import "package:flutter/material.dart";

void main() => runApp(const CaptureApp());

class CaptureApp extends StatelessWidget {
  const CaptureApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: "Light Engine Capture",
      theme: ThemeData(
        brightness: Brightness.dark,
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xff63d8ff),
          brightness: Brightness.dark,
        ),
        scaffoldBackgroundColor: const Color(0xff09101b),
        fontFamily: "sans",
      ),
      home: const CaptureScreen(),
    );
  }
}

class CaptureScreen extends StatefulWidget {
  const CaptureScreen({super.key});

  @override
  State<CaptureScreen> createState() => _CaptureScreenState();
}

class _CaptureScreenState extends State<CaptureScreen>
    with SingleTickerProviderStateMixin {
  late final AnimationController _orbit;
  bool _capturing = false;
  bool _offline = false;
  int _frames = 0;

  @override
  void initState() {
    super.initState();
    _orbit = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 18),
    )..repeat();
  }

  @override
  void dispose() {
    _orbit.dispose();
    super.dispose();
  }

  void _toggleCapture() {
    setState(() {
      _capturing = !_capturing;
      if (_capturing) {
        _frames += 24;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 18, 20, 12),
              child: Row(
                children: [
                  Container(
                    width: 36,
                    height: 36,
                    decoration: BoxDecoration(
                      color: const Color(0xff63d8ff),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: const Icon(Icons.view_in_ar, color: Color(0xff07111e)),
                  ),
                  const SizedBox(width: 12),
                  const Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text("LIGHT ENGINE",
                          style: TextStyle(fontWeight: FontWeight.w800, letterSpacing: 1.2)),
                      Text("GUIDED SPATIAL CAPTURE",
                          style: TextStyle(fontSize: 10, color: Color(0xff8297ab),
                              letterSpacing: 1.4)),
                    ],
                  ),
                  const Spacer(),
                  IconButton(
                    tooltip: "Simulate network state",
                    onPressed: () => setState(() => _offline = !_offline),
                    icon: Icon(_offline ? Icons.cloud_off : Icons.cloud_done),
                    color: _offline
                        ? const Color(0xffffae5e)
                        : const Color(0xff67e8ae),
                  ),
                ],
              ),
            ),
            Expanded(
              child: Stack(
                children: [
                  Positioned.fill(
                    child: AnimatedBuilder(
                      animation: _orbit,
                      builder: (context, _) => CustomPaint(
                        painter: SpatialPreviewPainter(_orbit.value * math.pi * 2),
                      ),
                    ),
                  ),
                  Positioned(
                    top: 18,
                    left: 18,
                    right: 18,
                    child: _GuidanceCard(capturing: _capturing),
                  ),
                  Positioned(
                    left: 20,
                    right: 20,
                    bottom: 24,
                    child: Column(
                      children: [
                        Row(
                          children: [
                            _Metric(label: "OVERLAP", value: "72%", good: true),
                            const SizedBox(width: 8),
                            _Metric(label: "FRAMES", value: "$_frames", good: true),
                            const SizedBox(width: 8),
                            _Metric(
                              label: _offline ? "SPOOLED" : "UPLOADED",
                              value: _offline ? "$_frames" : "$_frames",
                              good: !_offline,
                            ),
                          ],
                        ),
                        const SizedBox(height: 14),
                        SizedBox(
                          width: double.infinity,
                          height: 58,
                          child: FilledButton.icon(
                            onPressed: _toggleCapture,
                            style: FilledButton.styleFrom(
                              backgroundColor: _capturing
                                  ? const Color(0xffff795e)
                                  : const Color(0xff63d8ff),
                              foregroundColor: const Color(0xff07111e),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(16),
                              ),
                            ),
                            icon: Icon(_capturing ? Icons.stop_rounded : Icons.fiber_manual_record),
                            label: Text(
                              _capturing ? "FINISH THIS PASS" : "START WALKTHROUGH",
                              style: const TextStyle(fontWeight: FontWeight.w900,
                                  letterSpacing: 1.0),
                            ),
                          ),
                        ),
                        if (_offline)
                          const Padding(
                            padding: EdgeInsets.only(top: 10),
                            child: Text(
                              "OFFLINE — FULL-QUALITY FRAMES ARE SAFE ON THIS DEVICE",
                              style: TextStyle(
                                color: Color(0xffffae5e),
                                fontSize: 10,
                                fontWeight: FontWeight.w700,
                                letterSpacing: 0.8,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _GuidanceCard extends StatelessWidget {
  const _GuidanceCard({required this.capturing});
  final bool capturing;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: const Color(0xe61a273b),
        border: Border.all(color: const Color(0xff34475f)),
        borderRadius: BorderRadius.circular(16),
        boxShadow: const [
          BoxShadow(color: Color(0x66000000), blurRadius: 24, offset: Offset(0, 8)),
        ],
      ),
      child: Padding(
        padding: const EdgeInsets.all(15),
        child: Row(
          children: [
            Container(
              width: 38,
              height: 38,
              decoration: const BoxDecoration(
                color: Color(0x2267e8ae),
                shape: BoxShape.circle,
              ),
              child: Icon(
                capturing ? Icons.rotate_right : Icons.check_rounded,
                color: const Color(0xff67e8ae),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    capturing ? "MOVE SLOWLY AROUND THE SPACE" : "READY FOR A NEW PASS",
                    style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w800,
                        letterSpacing: 0.5),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    capturing
                        ? "Keep the previous surfaces in view. Depth and pose are stable."
                        : "The worker is paired. Capture can continue without a connection.",
                    style: const TextStyle(fontSize: 11, color: Color(0xffa5b7c8)),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Metric extends StatelessWidget {
  const _Metric({required this.label, required this.value, required this.good});
  final String label;
  final String value;
  final bool good;

  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        decoration: BoxDecoration(
          color: const Color(0xe6121d2d),
          border: Border.all(color: const Color(0xff34475f)),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(label, style: const TextStyle(fontSize: 9, color: Color(0xff8297ab),
                letterSpacing: 1.0)),
            const SizedBox(height: 4),
            Text(value, style: TextStyle(fontWeight: FontWeight.w800,
                color: good ? const Color(0xff67e8ae) : const Color(0xffffae5e))),
          ],
        ),
      ),
    );
  }
}

class SpatialPreviewPainter extends CustomPainter {
  SpatialPreviewPainter(this.rotation);
  final double rotation;

  Offset _project(double x, double y, double z, Size size) {
    final rx = x * math.cos(rotation) - z * math.sin(rotation);
    final rz = x * math.sin(rotation) + z * math.cos(rotation);
    return Offset(
      size.width * 0.5 + (rx - rz) * 25,
      size.height * 0.45 + (rx + rz) * 12 - y * 35,
    );
  }

  @override
  void paint(Canvas canvas, Size size) {
    final background = Paint()
      ..shader = const LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [Color(0xff0d1a2b), Color(0xff07101b)],
      ).createShader(Offset.zero & size);
    canvas.drawRect(Offset.zero & size, background);

    final grid = Paint()
      ..color = const Color(0xff263b52)
      ..strokeWidth = 1;
    for (var i = -7; i <= 7; i++) {
      canvas.drawLine(_project(i / 2, 0, -3.5, size),
          _project(i / 2, 0, 3.5, size), grid);
      canvas.drawLine(_project(-3.5, 0, i / 2, size),
          _project(3.5, 0, i / 2, size), grid);
    }

    final surface = Paint()
      ..color = const Color(0x3863d8ff)
      ..style = PaintingStyle.fill;
    final outline = Paint()
      ..color = const Color(0xff63d8ff)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2;
    final sheet = Path()
      ..moveTo(_project(-2.4, 1.2, -2.0, size).dx,
          _project(-2.4, 1.2, -2.0, size).dy)
      ..lineTo(_project(2.4, 1.2, -2.0, size).dx,
          _project(2.4, 1.2, -2.0, size).dy)
      ..lineTo(_project(2.4, 1.2, 2.0, size).dx,
          _project(2.4, 1.2, 2.0, size).dy)
      ..lineTo(_project(-2.4, 1.2, 2.0, size).dx,
          _project(-2.4, 1.2, 2.0, size).dy)
      ..close();
    canvas.drawPath(sheet, surface);
    canvas.drawPath(sheet, outline);

    final point = Paint()..color = const Color(0xffffae5e);
    canvas.drawCircle(_project(0.8, 0.8, 1.4, size), 9, point);
    final camera = Paint()..color = const Color(0xff67e8ae);
    canvas.drawCircle(_project(-2.3, 2.1, -2.3, size), 7, camera);
  }

  @override
  bool shouldRepaint(covariant SpatialPreviewPainter oldDelegate) =>
      oldDelegate.rotation != rotation;
}
