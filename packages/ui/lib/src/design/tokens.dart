import 'dart:math' as math;
import 'package:flutter/widgets.dart';
import '../core/json.dart';

const _white = Color(0xffffffff);
const _black = Color(0xff000000);

double contrastRatio(Color a, Color b) {
  final x = a.computeLuminance(), y = b.computeLuminance();
  return (math.max(x, y) + .05) / (math.min(x, y) + .05);
}

Color _ink(Color background) =>
    contrastRatio(background, _white) > contrastRatio(background, _black)
    ? _white
    : _black;

Color _mix(Color a, Color b, double fraction) => Color.lerp(a, b, fraction)!;

Color _adjust(Color from, Color to, bool Function(Color) accepts) {
  if (accepts(from)) return from;
  var low = 0.0, high = 1.0;
  for (var i = 0; i < 10; i++) {
    final middle = (low + high) / 2;
    if (accepts(_mix(from, to, middle))) {
      high = middle;
    } else {
      low = middle;
    }
  }
  return _mix(from, to, high);
}

Color _color(Object? value, Color fallback) {
  if (value is! String || !RegExp(r'^#[a-fA-F0-9]{6}$').hasMatch(value)) {
    return fallback;
  }
  return Color(0xff000000 | int.parse(value.substring(1), radix: 16));
}

const _palettes = {
  'glacier': [0xffffff, 0x171717, 0x285fc2, 0x0d0d0e, 0xf5f5f5, 0x3169c7],
  'neutral': [0xfcfcfc, 0x171717, 0x515151, 0x191919, 0xf2f2f2, 0xdedede],
  'tide': [0xf8fcfb, 0x132626, 0x0f766e, 0x131d1e, 0xe9f5f4, 0x2db6a5],
  'paper': [0xfcfaf6, 0x302a26, 0x95512c, 0x211e1c, 0xf4efe6, 0xd99266],
  'mist': [0xf7f9fc, 0x192331, 0x475980, 0x171c25, 0xe6ebf5, 0x88a7da],
  'alloy': [0xf3f3f2, 0x232424, 0xe4b722, 0x1c1d1e, 0xf3f2ee, 0xecc645],
};

/// Resolved once per appearance change. Text, interactive contrast and badge
/// polarity follow the actual canvas, including a user's custom background.
class RwTokens {
  RwTokens({
    bool dark = false,
    bool highContrast = false,
    bool reducedMotion = false,
    Json appearance = const {},
  }) {
    final preset = _palettes.containsKey(appearance['preset'])
        ? appearance['preset']
        : 'glacier';
    final palette = _palettes[preset]!;
    Color tone(int i) => Color(0xff000000 | palette[(dark ? 3 : 0) + i]);
    final custom = object(appearance[dark ? 'dark' : 'light']);
    final background = _color(custom['background'], tone(0));
    final foreground = _color(custom['foreground'], tone(1));
    final brand = _color(custom['accent'], tone(2));
    final ink = _ink(background);
    this.dark = ink == _white;
    final dim = this.dark;
    this.highContrast = switch (appearance['contrast']) {
      'more' => true,
      'normal' => false,
      _ => highContrast,
    };
    final high = this.highContrast;
    final target = high ? 7.0 : 4.5;
    bool fits(Color c) => contrastRatio(c, ink) >= target;
    l0 = _adjust(background, dim ? _black : _white, fits);
    final original = preset == 'glacier' && l0 == tone(0);
    final height = dim
        ? original
              ? .155
              : .128
        : .09;
    final front = _adjust(_mix(l0, ink, height), l0, fits);
    Color surface(double level) => _mix(l0, front, level / height);
    Color readable(Color c) => _adjust(
      c,
      ink,
      (value) =>
          contrastRatio(value, front) >= target &&
          contrastRatio(value, l0) >= target,
    );
    Color base(int light, int dark) => Color(0xff000000 | (dim ? dark : light));
    l1 = original ? base(0xf7f7f7, 0x19191a) : surface(dim ? .014 : .031);
    l2 = original
        ? base(0xffffff, 0x222223)
        : dim
        ? surface(.055)
        : l0;
    l3 = original
        ? base(0xffffff, 0x2c2c2c)
        : dim
        ? surface(.072)
        : l0;
    bubble = original ? base(0xefefef, 0x2b2b2b) : surface(dim ? .087 : .064);
    code = original ? base(0xf7f7f7, 0x202020) : surface(dim ? .044 : .031);
    shell = original ? base(0xf4f6f8, 0x0d0d0e) : surface(dim ? .024 : .038);
    composer = original
        ? base(0xf5f5f5, 0x202020)
        : dim
        ? front
        : surface(.033);
    active = original ? base(0xe9e9e9, 0x323234) : surface(dim ? .1 : .088);
    hover = ink.withValues(alpha: high ? .09 : .05);
    border = original && !high
        ? (dim ? const Color(0x12ffffff) : const Color(0x130f172a))
        : ink.withValues(alpha: high ? .30 : .07);
    border2 = original && !high
        ? (dim ? const Color(0x29ffffff) : const Color(0x24141414))
        : ink.withValues(alpha: high ? .45 : .14);
    border3 = ink.withValues(alpha: high ? .60 : .20);
    text = readable(foreground);
    final normal = original && !high && foreground == tone(1);
    secondary = normal
        ? base(0x545454, 0xc2c2c2)
        : readable(_mix(text, l0, dim ? .23 : .27));
    muted = normal ? base(0x626262, 0xaaaaaa) : readable(_mix(text, l0, .4));
    accent = _adjust(
      brand,
      ink,
      (c) => contrastRatio(c, l0) >= 3 && contrastRatio(c, _ink(c)) >= target,
    );
    accentInk = _ink(accent);
    final standardAccent = original && !high && brand == tone(2);
    accentBright = standardAccent ? base(0x2058d9, 0x8bb6ff) : readable(brand);
    accentSoft = standardAccent
        ? (dim ? const Color(0x1f81aeff) : const Color(0x14235ce2))
        : accent.withValues(alpha: .10);
    completed = readable(base(0x2058d9, 0x8bb6ff));
    good = readable(base(0x187350, 0x69d3a3));
    warn = readable(base(0x925208, 0xf0bc63));
    danger = readable(base(0xb72942, 0xff8a98));
    this.reducedMotion = reducedMotion || appearance['reduced'] == true;
    final speed = switch (appearance['motion']) {
      'subtle' => .8,
      'full' => 1.15,
      _ => 1.0,
    };
    Duration ms(int n) => this.reducedMotion
        ? Duration.zero
        : Duration(milliseconds: (n * speed).round());
    fast = ms(145);
    exit = ms(115);
    panel = ms(285);
    panelExit = ms(235);
    press = ms(80);
    release = ms(190);
    ripple = ms(340);
    density = switch (appearance['density']) {
      'compact' => -4,
      'relaxed' => 4,
      _ => 0,
    };
    bodySize = integer(appearance['size'], 15).clamp(13, 20).toDouble();
    readingWidth = integer(
      appearance['width'],
      768,
    ).clamp(640, 1080).toDouble();
    mono = switch (appearance['monoFont']) {
      'jetbrains' => 'JetBrains Mono',
      'cascadia' => 'Cascadia Code',
      _ => 'Cascadia Mono',
    };
    font = switch (appearance['font']) {
      'sans' => 'Inter',
      'serif' => 'Georgia',
      _ => 'Segoe UI',
    };
  }
  late final bool dark, highContrast, reducedMotion;
  Color get scrim => dark ? const Color(0x8006080c) : const Color(0x400f172a);
  late final Color l0,
      l1,
      l2,
      l3,
      text,
      secondary,
      muted,
      border,
      border2,
      border3;
  late final Color accent,
      accentInk,
      accentBright,
      accentSoft,
      active,
      hover,
      bubble,
      code,
      shell,
      composer,
      completed,
      good,
      danger,
      warn;
  late final double bodySize, readingWidth, density;
  late final String mono, font;
  late final Duration fast, exit, panel, panelExit, press, release, ripple;
  static const quickCurve = Cubic(.2, 0, 0, 1);
  static const pushCurve = Cubic(.30, .06, .20, 1);
  static const popCurve = Cubic(.32, 0, .34, 1);
  static const panelCurve = Cubic(.16, 1, .3, 1);
  static const releaseCurve = Cubic(.34, 1.56, .64, 1);
  static const pressedScale = .97, panelScale = .975, menuTravel = 4.0;
  static const small = 8.0, medium = 12.0, large = 18.0;
  static const fallback = [
    'PingFang SC',
    'Microsoft YaHei UI',
    'Microsoft YaHei',
    'Noto Sans SC',
    'packages/rovewire_ui/RovewireSans',
    'RovewireSans',
    'Noto Color Emoji',
    'sans-serif',
  ];
  double get menuRow => 32 + density + math.max(0, bodySize - 15);
  double get uiSize => bodySize - 1;
  double get captionSize => math.max(11, bodySize - 3);
}

class RwTheme extends InheritedTheme {
  const RwTheme({super.key, required this.tokens, required super.child});
  final RwTokens tokens;
  @override
  Widget wrap(BuildContext context, Widget child) =>
      RwTheme(tokens: tokens, child: child);
  @override
  bool updateShouldNotify(RwTheme oldWidget) => oldWidget.tokens != tokens;
}

extension RwContext on BuildContext {
  RwTokens get rw =>
      dependOnInheritedWidgetOfExactType<RwTheme>()?.tokens ??
      RwTokens(
        dark: MediaQuery.maybePlatformBrightnessOf(this) == Brightness.dark,
        highContrast: MediaQuery.maybeHighContrastOf(this) ?? false,
        reducedMotion: MediaQuery.maybeDisableAnimationsOf(this) ?? false,
      );
}
