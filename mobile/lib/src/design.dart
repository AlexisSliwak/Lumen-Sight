part of "app.dart";

const _background = Color(0xff0e0f11);
const _panel = Color(0xff1b1d20);
const _raised = Color(0xff25272c);
const _border = Color(0xff303239);
const _text = Color(0xfff6f5f2);
const _muted = Color(0xffafb1bb);
const _amber = Color(0xffffb657);
const _green = Color(0xff78deba);
const _coral = Color(0xffff9384);
const _iris = Color(0xffb4aaff);
const _rounded = BorderRadius.all(Radius.circular(20));
const _title = TextStyle(
  fontSize: 28,
  height: 1.16,
  fontWeight: FontWeight.w700,
  letterSpacing: -0.85,
);
const _heading = TextStyle(
  fontSize: 19,
  height: 1.24,
  fontWeight: FontWeight.w700,
  letterSpacing: -0.35,
);
const _detail = TextStyle(color: _muted, fontSize: 14, height: 1.45);
const _small = TextStyle(color: _muted, fontSize: 13, height: 1.35);
const _eyebrow = TextStyle(
  color: _muted,
  fontSize: 11,
  letterSpacing: 1.3,
  fontWeight: FontWeight.w700,
);

ThemeData _theme() {
  const shape = RoundedRectangleBorder(
    borderRadius: BorderRadius.all(Radius.circular(13)),
  );
  const outline = OutlineInputBorder(
    borderRadius: BorderRadius.all(Radius.circular(14)),
    borderSide: BorderSide(color: _border),
  );
  return ThemeData(
    colorScheme: const ColorScheme.dark(
      primary: _amber,
      onPrimary: Color(0xff21180d),
      secondary: _amber,
      secondaryContainer: Color(0xff3a2b1a),
      onSecondaryContainer: _amber,
      surface: _panel,
      surfaceContainer: _panel,
      surfaceContainerHigh: _raised,
      onSurface: _text,
      onSurfaceVariant: _muted,
      outline: Color(0xff72767f),
      error: _coral,
    ),
    scaffoldBackgroundColor: _background,
    dividerColor: _border,
    appBarTheme: const AppBarTheme(
      backgroundColor: _background,
      foregroundColor: _text,
      scrolledUnderElevation: 0,
      centerTitle: false,
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: _panel,
      indicatorColor: const Color(0xff45301c),
      height: 74,
      elevation: 0,
      labelTextStyle: WidgetStateProperty.resolveWith((states) => TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w600,
          color: states.contains(WidgetState.selected) ? _amber : _muted)),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        shape: shape,
        minimumSize: const Size(48, 48),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
          shape: shape, minimumSize: const Size(48, 48)),
    ),
    popupMenuTheme: const PopupMenuThemeData(color: _raised, shape: shape),
    inputDecorationTheme: const InputDecorationTheme(
      filled: true,
      fillColor: _panel,
      contentPadding: EdgeInsets.symmetric(horizontal: 18, vertical: 18),
      enabledBorder: outline,
      border: outline,
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.all(Radius.circular(14)),
        borderSide: BorderSide(color: _amber, width: 1.5),
      ),
    ),
  );
}

class _Mark extends CustomPainter {
  const _Mark();

  @override
  void paint(Canvas canvas, Size size) {
    canvas.translate(size.width / 2, size.height / 2);
    canvas.scale(size.shortestSide / 40);
    final pen = Paint()
      ..color = _amber
      ..strokeWidth = 3.2
      ..strokeCap = StrokeCap.round;
    for (var i = 0; i < 12; i++) {
      canvas.drawLine(
          const Offset(0, -17.2), Offset(0, i % 3 == 0 ? -6.2 : -10.2), pen);
      canvas.rotate(math.pi / 6);
    }
  }

  @override
  bool shouldRepaint(_Mark oldDelegate) => false;
}

class _Brand extends StatelessWidget {
  const _Brand();

  @override
  Widget build(BuildContext context) => const Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          CustomPaint(size: Size.square(32), painter: _Mark()),
          SizedBox(width: 9),
          Flexible(
              child: Text("LumenSight",
                  style: TextStyle(
                      fontSize: 22,
                      fontWeight: FontWeight.w700,
                      letterSpacing: -0.65))),
        ],
      );
}

class _Glyph extends StatelessWidget {
  const _Glyph(this.icon, {this.color = _amber, this.size = 42});
  final IconData icon;
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) => Container(
        height: size,
        width: size,
        decoration: BoxDecoration(
          color: color.withValues(alpha: .105),
          borderRadius: BorderRadius.circular(size * .32),
        ),
        child: Icon(icon, size: size * .55, color: color),
      );
}

class _Status extends StatelessWidget {
  const _Status(this.label, {this.color = _green});
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          DecoratedBox(
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
            child: const SizedBox.square(dimension: 7),
          ),
          const SizedBox(width: 7),
          Flexible(
              child: Text(label,
                  style: _small.copyWith(
                      color: color, fontWeight: FontWeight.w600))),
        ],
      );
}

class _Panel extends StatelessWidget {
  const _Panel(
      {required this.child,
      this.onTap,
      this.padding = const EdgeInsets.all(18),
      super.key});
  final Widget child;
  final VoidCallback? onTap;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) => Material(
        color: _panel,
        borderRadius: _rounded,
        clipBehavior: Clip.antiAlias,
        child: InkWell(
            onTap: onTap, child: Padding(padding: padding, child: child)),
      );
}

class _MetricRow extends StatelessWidget {
  const _MetricRow({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 5),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Expanded(child: Text(label, style: _detail)),
          const SizedBox(width: 12),
          Expanded(
              child: Text(value,
                  textAlign: TextAlign.end,
                  style: _detail.copyWith(
                      color: _text, fontWeight: FontWeight.w600))),
        ]),
      );
}

class _EmptyState extends StatelessWidget {
  const _EmptyState(
      {required this.icon, required this.title, required this.detail});
  final IconData icon;
  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 44, horizontal: 16),
        child: Column(children: [
          _Glyph(icon, size: 64),
          const SizedBox(height: 18),
          Text(title, style: _heading, textAlign: TextAlign.center),
          const SizedBox(height: 8),
          Text(detail, textAlign: TextAlign.center, style: _detail),
        ]),
      );
}

class _InlineError extends StatelessWidget {
  const _InlineError(this.message);
  final String message;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Text(message, style: _detail.copyWith(color: _coral)),
      );
}

String _label(String value) => value
    .replaceAll("_", " ")
    .replaceAllMapped(RegExp(r"([a-z])([A-Z])"), (m) => "${m[1]} ${m[2]}")
    .split(" ")
    .where((part) => part.isNotEmpty)
    .map((part) => "${part[0].toUpperCase()}${part.substring(1)}")
    .join(" ");

String _reportedLabel(ReportedLightState value) => switch (value) {
      ReportedLightState.on => "ON",
      ReportedLightState.off => "OFF",
      ReportedLightState.unknown => "UNKNOWN",
      ReportedLightState.unavailable => "UNAVAILABLE",
    };

String _cameraStateLabel(CameraConnectionState value) => switch (value) {
      CameraConnectionState.authError => "Authentication error",
      _ => _label(value.name),
    };

String _depthLabel(CaptureDepthMode value) => switch (value) {
      CaptureDepthMode.metric => "Metric depth",
      CaptureDepthMode.estimated => "RGB fallback · Depth estimated at edge",
      CaptureDepthMode.unavailable => "Depth unavailable",
    };

String _timeLabel(DateTime value) {
  final local = value.toLocal();
  return "${local.year.toString().padLeft(4, "0")}-"
      "${local.month.toString().padLeft(2, "0")}-"
      "${local.day.toString().padLeft(2, "0")} "
      "${local.hour.toString().padLeft(2, "0")}:"
      "${local.minute.toString().padLeft(2, "0")}";
}
