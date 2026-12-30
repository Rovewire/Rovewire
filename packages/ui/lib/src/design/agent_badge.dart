import 'package:flutter/widgets.dart';
import 'package:path_drawing/path_drawing.dart' show parseSvgPathData;

import 'tokens.dart';

part 'agent_marks.dart';

/// Use [avatar] for session rows and headers. Set it to false beside a name.
/// Both layouts use the same software mark on their respective surfaces.
/// [announce] exposes a single image label when there is no adjacent name.
class AgentBadge extends StatelessWidget {
  const AgentBadge(
    this.label, {
    super.key,
    this.size = 18,
    this.avatar = true,
    this.offline = false,
    this.announce = false,
    this.surface,
  }) : assert(size > 0 && size < double.infinity);

  final String label;
  final double size;
  final bool avatar;
  final bool offline;
  final bool announce;

  /// Resolved opaque backing for a selected row or a nested custom surface.
  final Color? surface;

  @override
  Widget build(BuildContext context) {
    final theme = context.rw;
    final base = avatar ? theme.l1 : theme.l0;
    final backing = surface == null ? base : Color.alphaBlend(surface!, base);
    final (agent, number) = _identify(label);
    final monogram = agent == null ? _initials(label) : null;
    final colors = _colors(
      agent,
      monogram?.hue,
      theme,
      backing,
      offline: offline,
    );
    Widget tile = DecoratedBox(
      decoration: BoxDecoration(
        color: colors.fill,
        borderRadius: BorderRadius.circular(size * .32),
      ),
      child: agent == null
          ? _Monogram(monogram!.text, size: size, color: colors.ink)
          : CustomPaint(
              painter: _Glyph(
                _layersFor(agent),
                colors.ink,
                box: _viewBox(agent, size),
                highContrast: theme.highContrast,
              ),
            ),
    );
    if (announce && number != null) {
      final ordinal = _legible(
        offline ? _gray(theme.secondary) : theme.secondary,
        offline ? _gray(backing) : backing,
        theme.highContrast,
      );
      tile = Stack(
        fit: StackFit.expand,
        clipBehavior: Clip.none,
        children: [
          tile,
          _Ordinal(
            number: number,
            size: size,
            surface: ordinal.fill,
            ink: ordinal.ink,
          ),
        ],
      );
    }
    final child = SizedBox.square(dimension: size, child: tile);
    if (!announce) return ExcludeSemantics(child: child);
    final name = label.trim().isEmpty ? 'Agent' : label;
    return Semantics(
      image: true,
      excludeSemantics: true,
      label: offline ? '$name，离线' : name,
      child: child,
    );
  }
}

/// The compact brand symbol. Palette previews may supply their own ink.
class RovewireMark extends StatelessWidget {
  const RovewireMark({super.key, this.width = 24, this.color})
    : assert(width > 0 && width < double.infinity);

  final double width;
  final Color? color;

  @override
  Widget build(BuildContext context) => CustomPaint(
    size: Size(width, (width * 157 / 208).roundToDouble()),
    painter: _Glyph(
      _rovewire,
      color ?? context.rw.text,
      box: const Rect.fromLTWH(24, 50, 208, 157),
    ),
  );
}

enum _Agent {
  codex,
  deepseek,
  claude,
  antigravity,
  pi,
  hermes,
  qoder,
  kimi,
  cline,
  minimax,
  copilot,
  kilo,
  opencode,
  cursor,
  zcode,
}

final _separators = RegExp(r'[\s_]+');
final _installation = RegExp(r'-?(?:#?([1-9]\d?)|\(([1-9]\d?)\))$');

final _executable = RegExp(r'\.(exe|cmd|ps1)$');

// The generic name "Agent" is not a Cursor identifier. Only the explicit
// wrappers from its discovery rule have that association.
_Agent? _family(String key) {
  if (key == 'agent.cmd' || key == 'agent.ps1') return _Agent.cursor;
  return switch (key.replaceFirst(_executable, '')) {
    'codex' || '@openai/codex' => _Agent.codex,
    'dsh' ||
    'deepseek' ||
    'deepseek-harness' ||
    '@deepseek-ai/dsh' => _Agent.deepseek,
    'claude-code' ||
    'claudecode' ||
    'claude' ||
    '@anthropic-ai/claude-code' => _Agent.claude,
    'antigravity' || 'agy' => _Agent.antigravity,
    'pi' ||
    'pi-coding-agent' ||
    '@earendil-works/pi-coding-agent' ||
    '@mariozechner/pi-coding-agent' => _Agent.pi,
    'hermes' || 'hermes-agent' || 'hermesagent' => _Agent.hermes,
    'qoder' ||
    'qodercli' ||
    'qodercn' ||
    'qoderclicn' ||
    '@qoder-ai/qodercli' ||
    '@qodercn-ai/qoderclicn' => _Agent.qoder,
    'kimi' ||
    'kimi-code' ||
    'kimicode' ||
    'kimi-code-win32-x64' ||
    '@moonshot-ai/kimi-code' => _Agent.kimi,
    'cline' => _Agent.cline,
    'minimax' ||
    'minimax-code' ||
    'minimaxcode' ||
    'mcode' ||
    '@minimax-ai/code' => _Agent.minimax,
    'copilot' ||
    'github-copilot' ||
    'githubcopilot' ||
    '@github/copilot' => _Agent.copilot,
    'kilo' || 'kilo-code' || 'kilocode' || '@kilocode/cli' => _Agent.kilo,
    'opencode' ||
    'open-code' ||
    'opencode-cli' ||
    'opencode-ai' ||
    '@opencode/cli' => _Agent.opencode,
    'cursor' || 'cursor-agent' => _Agent.cursor,
    'zcode' ||
    'z-code' ||
    'zcode-windows-x64' ||
    'zcode-windows-arm64' => _Agent.zcode,
    _ => null,
  };
}

// Match the full identifier first (some executable names end in x64). Recognize
// a one- or two-digit installation only when the prefix is a known application.
(_Agent?, String?) _identify(String label) {
  final key = label.trim().toLowerCase().replaceAll(_separators, '-');
  final exact = _family(key);
  if (exact != null) return (exact, null);
  final suffix = _installation.firstMatch(key);
  if (suffix == null) return (null, null);
  final prefix = key.substring(0, suffix.start);
  // A number after the bare model family is ambiguous, e.g. "Claude 3".
  if (prefix == 'claude' || prefix == 'deepseek') return (null, null);
  final family = _family(prefix);
  return (family, family == null ? null : suffix[1] ?? suffix[2]);
}

// Pi has four equal cells. Fit them to whole logical pixels at common sizes.
// Centre the shorter Claude Code body on its actual bounds, y=5 through 20.
Rect _viewBox(_Agent agent, double size) {
  if (agent == _Agent.codex && size >= 12 && size <= 24) {
    // Keep the thin terminal cutout off the boundary between pixel rows.
    const dash = 15.394;
    final scale = size / 28;
    final y = size / 2 + (dash - 12) * scale;
    final shift = (y - y.floor() - .5) / scale;
    return Rect.fromLTWH(-2, -2 + shift, 28, 28);
  }
  if (agent == _Agent.pi && size >= 12) {
    final pixels = (size * .72 / 4).round() * 4;
    final units = size * 22 / pixels;
    return Rect.fromCenter(
      center: const Offset(12, 12),
      width: units,
      height: units,
    );
  }
  return switch (agent) {
    _Agent.claude when size <= 16 => const Rect.fromLTWH(-1, -.5, 26, 26),
    _Agent.claude => const Rect.fromLTWH(-2, -1.5, 28, 28),
    _Agent.antigravity ||
    _Agent.cline ||
    _Agent.qoder ||
    _Agent.cursor => const Rect.fromLTWH(-3, -3, 30, 30),
    _Agent.kimi => const Rect.fromLTWH(-1, -3, 27, 27),
    _Agent.kilo => const Rect.fromLTWH(-4, -4, 32, 32),
    _Agent.copilot => const Rect.fromLTWH(-1, -1, 26, 26),
    _ => const Rect.fromLTWH(-2, -2, 28, 28),
  };
}

class _Glyph extends CustomPainter {
  const _Glyph(
    this.layers,
    this.ink, {
    required this.box,
    this.highContrast = false,
  });

  final List<_Layer> layers;
  final Color ink;
  final Rect box;
  final bool highContrast;

  @override
  void paint(Canvas canvas, Size size) {
    final scale = size.width / box.width;
    final fit = scale < size.height / box.height
        ? scale
        : size.height / box.height;
    final paint = Paint();
    canvas.save();
    canvas.translate(size.width / 2, size.height / 2);
    canvas.scale(fit);
    canvas.translate(-box.center.dx, -box.center.dy);
    for (final layer in layers) {
      // Keep both halves of Qoder legible on high-contrast surfaces.
      paint.color = highContrast || layer.opacity == 1
          ? ink
          : ink.withValues(alpha: ink.a * layer.opacity);
      canvas.drawPath(layer.path, paint);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_Glyph old) =>
      old.layers != layers ||
      old.ink != ink ||
      old.box != box ||
      old.highContrast != highContrast;
}

// Keep the same initials and tint for composed and decomposed Latin
// names. Only fold canonical pairs in Latin-1 and Latin Extended-A. Other
// scripts keep their grapheme clusters, including attached marks.
final _latinAccent = RegExp(r'([a-zA-Z])([\u0300-\u036f])');
const _latinPairs = {
  '\u0300': ('AEIOUaeiou', 'ÀÈÌÒÙàèìòù'),
  '\u0301': ('AEIOUYaeiouyCcLlNnRrSsZz', 'ÁÉÍÓÚÝáéíóúýĆćĹĺŃńŔŕŚśŹź'),
  '\u0302': ('AEIOUaeiouCcGgHhJjSsWwYy', 'ÂÊÎÔÛâêîôûĈĉĜĝĤĥĴĵŜŝŴŵŶŷ'),
  '\u0303': ('ANOanoIiUu', 'ÃÑÕãñõĨĩŨũ'),
  '\u0304': ('AaEeIiOoUu', 'ĀāĒēĪīŌōŪū'),
  '\u0306': ('AaEeGgIiOoUu', 'ĂăĔĕĞğĬĭŎŏŬŭ'),
  '\u0307': ('CcEeGgIZz', 'ĊċĖėĠġİŻż'),
  '\u0308': ('AEIOUaeiouyY', 'ÄËÏÖÜäëïöüÿŸ'),
  '\u030a': ('AaUu', 'ÅåŮů'),
  '\u030b': ('OoUu', 'ŐőŰű'),
  '\u030c': ('CcDdEeLlNnRrSsTtZz', 'ČčĎďĚěĽľŇňŘřŠšŤťŽž'),
  '\u0327': ('CcGgKkLlNnRrSsTt', 'ÇçĢģĶķĻļŅņŖŗŞşŢţ'),
  '\u0328': ('AaEeIiUu', 'ĄąĘęĮįŲų'),
};
String _composeLatin(String label) => label.replaceAllMapped(_latinAccent, (m) {
  final pair = _latinPairs[m[2]];
  final index = pair?.$1.indexOf(m[1]!) ?? -1;
  return index < 0 ? m[0]! : pair!.$2[index];
});

final _words = RegExp(r'\p{L}[\p{L}\p{M}]*|\p{N}+', unicode: true);

({String text, int? hue}) _initials(String label) {
  final words = _words.allMatches(_composeLatin(label)).map((m) => m[0]!);
  final text = words.take(2).map((word) {
    final first = word.characters.first;
    return first == 'ß' ? 'S' : first.toUpperCase().characters.first;
  }).join();
  if (text.isEmpty) return (text: '', hue: null);
  // Full names, including numbers, distinguish adapters with the same initials.
  var hash = 0;
  for (final code in words.join(' ').toLowerCase().runes) {
    hash = (hash * 31 + code).toUnsigned(32);
  }
  return (text: text, hue: (hash + 151) % 360);
}

class _Monogram extends StatelessWidget {
  const _Monogram(this.text, {required this.size, required this.color});
  final String text;
  final double size;
  final Color color;

  @override
  Widget build(BuildContext context) {
    if (text.isEmpty) {
      return Center(
        child: SizedBox.square(
          dimension: size * .35,
          child: DecoratedBox(
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
        ),
      );
    }
    final pair = text.characters.length == 2;
    // Keep the optical height of a single cap close to the paired initials
    // in large recent-session avatars, retaining extra weight on small rows.
    final largeCap = !pair && size >= 30;
    final height =
        size *
        (pair
            ? .525
            : largeCap
            ? .56
            : .6);
    // Leave space for descenders on large capitals. Split negative leading
    // evenly so tall fallback fonts keep the same baseline.
    return Align(
      alignment: Alignment(0, largeCap ? -.06 : .06),
      child: SizedBox(
        width: size * .725,
        height: height,
        child: FittedBox(
          fit: pair ? BoxFit.fill : BoxFit.scaleDown,
          child: Text(
            text,
            textScaler: TextScaler.noScaling,
            maxLines: 1,
            style: TextStyle(
              inherit: false,
              fontFamily: context.rw.font,
              fontFamilyFallback: RwTokens.fallback,
              fontSize: height,
              height: 1,
              leadingDistribution: TextLeadingDistribution.even,
              fontWeight: FontWeight.w700,
              color: color,
            ),
          ),
        ),
      ),
    );
  }
}

class _Ordinal extends StatelessWidget {
  const _Ordinal({
    required this.number,
    required this.size,
    required this.surface,
    required this.ink,
  });
  final double size;
  final String number;
  final Color surface;
  final Color ink;

  @override
  Widget build(BuildContext context) {
    final recent = size >= 30;
    final fontSize = (context.rw.captionSize - 1).clamp(10.0, 12.0);
    return PositionedDirectional(
      end: -4,
      bottom: recent ? -3 : -2,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: surface,
          borderRadius: BorderRadius.circular(fontSize),
        ),
        child: Padding(
          padding: recent
              ? const EdgeInsets.symmetric(vertical: 1, horizontal: 2)
              : EdgeInsets.zero,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: recent ? 15 : 11),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                number,
                textScaler: TextScaler.noScaling,
                style: TextStyle(
                  inherit: false,
                  color: ink,
                  fontSize: fontSize,
                  height: 1,
                  leadingDistribution: TextLeadingDistribution.even,
                  fontFamily: context.rw.font,
                  fontFamilyFallback: RwTokens.fallback,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

Color _gray(Color color) {
  final value = (255 * (.2126 * color.r + .7152 * color.g + .0722 * color.b))
      .round();
  return Color.fromARGB(255, value, value, value);
}

typedef _Palette = ({Color ink, Color fill});

_Palette _colors(
  _Agent? agent,
  int? hue,
  RwTokens theme,
  Color surface, {
  required bool offline,
}) {
  final dark = _isDark(surface);
  final neutral = Color.alphaBlend(theme.hover, surface);
  if (offline) {
    return _legible(_gray(theme.secondary), _gray(neutral), theme.highContrast);
  }
  // Monochrome artwork keeps small cutouts clear against each tinted surface.
  final brand = switch (agent) {
    _Agent.codex =>
      dark
          ? (ink: const Color(0xffc3c0ff), fill: const Color(0xff333267))
          : (ink: const Color(0xff3941e0), fill: const Color(0xffe4e5ff)),
    _Agent.claude =>
      dark
          ? (ink: const Color(0xffffb698), fill: const Color(0xff5e3325))
          : (ink: const Color(0xffa43b18), fill: const Color(0xffffe3d7)),
    _Agent.deepseek =>
      dark
          ? (ink: const Color(0xffa5bdff), fill: const Color(0xff1b3675))
          : (ink: const Color(0xff264cd6), fill: const Color(0xffe1ebff)),
    _Agent.antigravity =>
      dark
          ? (ink: const Color(0xff83e7c1), fill: const Color(0xff143f35))
          : (ink: const Color(0xff00684d), fill: const Color(0xffd6f5e8)),
    _Agent.pi || _Agent.opencode || _Agent.cursor =>
      dark
          ? (ink: const Color(0xfff6f6f6), fill: const Color(0xff38383c))
          : (ink: const Color(0xff19191a), fill: const Color(0xffe5e6e9)),
    _Agent.hermes =>
      dark
          ? (ink: const Color(0xffffd293), fill: const Color(0xff503415))
          : (ink: const Color(0xff90500e), fill: const Color(0xffffedd6)),
    _Agent.qoder =>
      dark
          ? (ink: const Color(0xff89f0d0), fill: const Color(0xff113c38))
          : (ink: const Color(0xff006047), fill: const Color(0xffd8f8ef)),
    _Agent.kimi =>
      dark
          ? (ink: const Color(0xffadccff), fill: const Color(0xff22365e))
          : (ink: const Color(0xff134ab1), fill: const Color(0xffe5efff)),
    _Agent.cline =>
      dark
          ? (ink: const Color(0xffd2dcf1), fill: const Color(0xff2c3c55))
          : (ink: const Color(0xff2b3f62), fill: const Color(0xffe5ebf5)),
    _Agent.minimax =>
      dark
          ? (ink: const Color(0xffffafca), fill: const Color(0xff58253e))
          : (ink: const Color(0xffaa205a), fill: const Color(0xffffe4ed)),
    _Agent.copilot =>
      dark
          ? (ink: const Color(0xffd4bdff), fill: const Color(0xff432b68))
          : (ink: const Color(0xff5b289f), fill: const Color(0xfff1e9ff)),
    _Agent.kilo =>
      dark
          ? (ink: const Color(0xffffe15d), fill: const Color(0xff463910))
          : (ink: const Color(0xff4b3900), fill: const Color(0xffffeb77)),
    _Agent.zcode =>
      dark
          ? (ink: const Color(0xffd5d1ff), fill: const Color(0xff343451))
          : (ink: const Color(0xff343365), fill: const Color(0xffedecff)),
    null => null,
  };
  final ink =
      brand?.ink ??
      (hue == null
          ? theme.secondary
          : HSLColor.fromAHSL(
              1,
              hue.toDouble(),
              dark ? .55 : .60,
              dark ? .78 : .24,
            ).toColor());
  return _legible(ink, brand?.fill ?? neutral, theme.highContrast);
}

// Equal black/white contrast occurs at relative luminance sqrt(.0525) - .05.
bool _isDark(Color surface) => surface.computeLuminance() < .1791287847;

_Palette _legible(Color ink, Color fill, bool high) {
  ink = Color(ink.toARGB32());
  fill = Color(fill.toARGB32());
  final target = high ? 7.0 : 4.5;
  if (contrastRatio(ink, fill) >= target) return (ink: ink, fill: fill);
  const white = Color(0xffffffff), black = Color(0xff000000);
  final dark = _isDark(fill);
  final strongest = dark ? white : black;
  // A mid-tone custom surface can make even the strongest ink insufficient.
  // Adjust the tile as well in that case, without fading the glyph.
  final paper = dark ? const Color(0xff191919) : white;
  final endpoint = contrastRatio(strongest, fill) < target ? paper : fill;
  for (var i = 1; i < 8; i++) {
    final fg = Color(Color.lerp(ink, strongest, i / 8)!.toARGB32());
    final bg = Color(Color.lerp(fill, endpoint, i / 8)!.toARGB32());
    if (contrastRatio(fg, bg) >= target) return (ink: fg, fill: bg);
  }
  return (ink: strongest, fill: endpoint);
}
