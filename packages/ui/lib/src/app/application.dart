import 'dart:async';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter_localizations/flutter_localizations.dart';
import '../design/components.dart';
import 'commands.dart';
import 'runtime.dart';
import 'workbench.dart';

bool _initialized = false;

/// Call before runApp in a host process. No networking or platform selection.
void prepareRovewire() {
  if (_initialized) return;
  _initialized = true;
  LucideIcons.forceCompileTimeTreeShaking();
  LicenseRegistry.addLicense(() async* {
    for (final entry in const {
      'Noto Sans SC': 'fonts/OFL.txt',
      'Lobe Icons': 'licenses/lobe-icons.txt',
    }.entries) {
      yield LicenseEntryWithLineBreaks([
        entry.key,
      ], await rootBundle.loadString('packages/rovewire_ui/${entry.value}'));
    }
  });
}

class RovewireApp extends StatefulWidget {
  const RovewireApp({
    super.key,
    required this.runtime,
    this.desktopBar,
    this.navigatorKey,
  });
  final WorkbenchRuntime runtime;
  final DesktopBar? desktopBar;
  final GlobalKey<NavigatorState>? navigatorKey;
  @override
  State<RovewireApp> createState() => _AppState();
}

class _AppState extends State<RovewireApp> with WidgetsBindingObserver {
  WorkbenchRuntime get runtime => widget.runtime;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(runtime.start());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    runtime.sessions.visibility(
      state == AppLifecycleState.resumed || state == AppLifecycleState.inactive,
    );
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    runtime.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ValueListenableBuilder(
    valueListenable: runtime.preferences,
    builder: (context, _, child) {
      final p = runtime.preferences;
      final device = MediaQuery.platformBrightnessOf(context);
      final t = RwTokens(
        dark: switch (p.mode) {
          'light' => false,
          'dark' => true,
          _ => device == Brightness.dark,
        },
        highContrast: MediaQuery.highContrastOf(context),
        reducedMotion: MediaQuery.disableAnimationsOf(context),
        appearance: p.appearance,
      );
      return RwTheme(
        tokens: t,
        child: MaterialApp(
          navigatorKey: widget.navigatorKey,
          title: 'Rovewire',
          debugShowCheckedModeBanner: false,
          theme: _material(t),
          themeAnimationDuration: Duration.zero,
          locale: const Locale('zh', 'CN'),
          supportedLocales: const [Locale('zh', 'CN'), Locale('en')],
          // Keep the SDK delegate available on Flutter-OH 3.44.
          // ignore: deprecated_member_use
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          builder: (context, nav) => _ScaledCanvas(scale: p.zoom, child: nav!),
          home: child,
        ),
      );
    },
    child: Workbench(runtime: runtime, desktopBar: widget.desktopBar),
  );
}

ThemeData _material(RwTokens t) {
  final brightness = t.dark ? Brightness.dark : Brightness.light;
  final colorScheme =
      ColorScheme.fromSeed(
        seedColor: t.accent,
        brightness: brightness,
      ).copyWith(
        surface: t.l0,
        onSurface: t.text,
        surfaceContainer: t.l1,
        primary: t.accent,
        onPrimary: t.accentInk,
        secondary: t.accentBright,
        error: t.danger,
        outline: t.border2,
        surfaceTint: Colors.transparent,
      );
  final base = ThemeData(
    colorScheme: colorScheme,
    canvasColor: t.l0,
    scaffoldBackgroundColor: t.l0,
    scrollbarTheme: rwScrollbarTheme(t),
    dividerColor: t.border,
    disabledColor: t.muted,
    hoverColor: t.hover,
    focusColor: t.accentSoft,
    splashFactory: NoSplash.splashFactory,
    highlightColor: Colors.transparent,
    iconTheme: IconThemeData(color: t.secondary, size: 16),
    fontFamily: t.font,
    fontFamilyFallback: RwTokens.fallback,
    textSelectionTheme: TextSelectionThemeData(
      cursorColor: t.accentBright,
      selectionColor: t.accent.withValues(alpha: t.dark ? .45 : .22),
      selectionHandleColor: t.accentBright,
    ),
    tooltipTheme: TooltipThemeData(
      decoration: BoxDecoration(
        color: t.text,
        borderRadius: BorderRadius.circular(7),
      ),
      textStyle: TextStyle(
        color: t.l0,
        fontFamily: t.font,
        fontFamilyFallback: RwTokens.fallback,
        fontSize: 12,
        height: 1.4,
      ),
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
      waitDuration: const Duration(milliseconds: 460),
    ),
    inputDecorationTheme: InputDecorationTheme(
      isDense: true,
      border: InputBorder.none,
      enabledBorder: InputBorder.none,
      focusedBorder: InputBorder.none,
      contentPadding: EdgeInsets.zero,
      hintStyle: TextStyle(color: t.muted),
    ),
  );
  final theme = base.textTheme.apply(bodyColor: t.text, displayColor: t.text);
  TextStyle size(TextStyle? base, double size) =>
      base!.copyWith(fontSize: size, height: 1.5, letterSpacing: 0);
  return base.copyWith(
    textTheme: theme.copyWith(
      bodyLarge: size(theme.bodyLarge, t.bodySize),
      bodyMedium: size(theme.bodyMedium, t.uiSize),
      bodySmall: size(theme.bodySmall, t.captionSize),
      titleMedium: size(theme.titleMedium, t.bodySize),
    ),
  );
}

/// Zoom is independent from the OS text accessibility factor. A single
/// transformed viewport keeps keyboard insets, overlay menus and hits aligned.
class _ScaledCanvas extends StatelessWidget {
  const _ScaledCanvas({required this.scale, required this.child});
  final double scale;
  final Widget child;
  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final size = media.size / scale;
    final inner = MediaQuery(
      data: media.copyWith(
        size: size,
        padding: media.padding / scale,
        viewPadding: media.viewPadding / scale,
        viewInsets: media.viewInsets / scale,
        systemGestureInsets: media.systemGestureInsets / scale,
      ),
      child: child,
    );
    return FittedBox(
      fit: BoxFit.fill,
      alignment: Alignment.topLeft,
      child: SizedBox.fromSize(size: size, child: inner),
    );
  }
}
