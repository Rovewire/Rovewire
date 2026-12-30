import 'dart:ui' as ui;

import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/agent_badge.dart';
import 'package:rovewire_ui/src/design/tokens.dart';

const _boundary = ValueKey('badge');
// The first alias in each row is the discovery agent ID.
const _catalog = {
  'Codex': ['codex', '@openai/codex', 'codex.cmd'],
  'Claude Code': [
    'claude-code',
    'Claude',
    ' CLAUDE  code ',
    'claude_code',
    'claudecode',
    '@anthropic-ai/claude-code',
  ],
  'DSH': [
    'dsh',
    'DeepSeek',
    'DeepSeek Harness',
    'DEEPSEEK_HARNESS',
    'deepseek-harness',
    ' dSh ',
    '@deepseek-ai/dsh',
  ],
  'Antigravity': ['antigravity', 'agy', 'AGY.EXE'],
  'Pi': [
    'pi',
    'pi-coding-agent',
    '@earendil-works/pi-coding-agent',
    '@mariozechner/pi-coding-agent',
  ],
  'Cline': ['cline', 'cline.ps1'],
  'GitHub Copilot': [
    'copilot',
    'github-copilot',
    'GitHubCopilot',
    '@github/copilot',
  ],
  'Cursor': [
    'cursor',
    'cursor-agent',
    'cursor-agent.exe',
    'agent.cmd',
    'agent.ps1',
  ],
  'Hermes Agent': ['hermes', 'hermes-agent', 'HermesAgent'],
  'Kilo': ['kilo', 'Kilo Code', 'kilocode', '@kilocode/cli'],
  'Kimi Code': [
    'kimi-code',
    'kimi',
    'KimiCode',
    'kimi-code-win32-x64.exe',
    '@moonshot-ai/kimi-code',
  ],
  'MiniMax Code': [
    'minimax-code',
    'MiniMax',
    'MiniMaxCode',
    'mcode',
    'mcode.cmd',
    '@minimax-ai/code',
  ],
  'OpenCode': [
    'opencode',
    'Open Code',
    'opencode-ai',
    'opencode-cli.exe',
    '@opencode/cli',
  ],
  'Qoder': [
    'qoder',
    'qodercli',
    'qoderclicn',
    'qodercn',
    '@qoder-ai/qodercli',
    '@qodercn-ai/qoderclicn',
  ],
  'ZCode': ['zcode', 'Z Code', 'zcode-windows-x64.exe', 'zcode-windows-arm64.exe'],
};
final _families = _catalog.keys;

Future<void> _show(WidgetTester tester, Widget badge, {RwTokens? tokens}) =>
    tester.pumpWidget(
      Directionality(
        textDirection: TextDirection.ltr,
        child: RwTheme(
          tokens: tokens ?? RwTokens(),
          child: Center(
            child: RepaintBoundary(key: _boundary, child: badge),
          ),
        ),
      ),
    );

// Check the actual glyph, not just its parameters. At 4x even the narrow
// line marks have fully covered pixels separate from the rounded tile.
Future<List<int>> _pixels(WidgetTester tester, {double pixelRatio = 4}) async {
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    find.byKey(_boundary),
  );
  return (await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: pixelRatio);
    try {
      final bytes = (await image.toByteData(
        format: ui.ImageByteFormat.rawRgba,
      ))!;
      return [
        for (var i = 0; i < bytes.lengthInBytes; i += 4) bytes.getUint32(i),
      ];
    } finally {
      image.dispose();
    }
  }))!;
}

Color _fill(WidgetTester tester) {
  final tile = find
      .descendant(
        of: find.byKey(_boundary),
        matching: find.byType(DecoratedBox),
      )
      .first;
  final decoration =
      tester.widget<DecoratedBox>(tile).decoration as BoxDecoration;
  return decoration.color!;
}

Color _opaque(int rgba) => Color(0xff000000 | (rgba >> 8));

Future<double> _contrast(WidgetTester tester, {bool gray = false}) async {
  final fill = Color(_fill(tester).toARGB32());
  final rgba = await _pixels(tester);
  final opaque = rgba.where((pixel) => pixel & 255 == 255).toSet();
  expect(opaque, isNotEmpty);
  var best = 1.0;
  for (final pixel in opaque) {
    final ink = _opaque(pixel);
    if (gray) {
      expect(ink.r, ink.g);
      expect(ink.g, ink.b);
    }
    final ratio = contrastRatio(fill, ink);
    if (ratio > best) best = ratio;
  }
  return best;
}

void main() {
  testWidgets(
    'each adapter has distinct pixels and all discovery aliases share its mark',
    (tester) async {
      final seen = <List<int>>[];
      for (final entry in _catalog.entries) {
        await _show(tester, AgentBadge(entry.key));
        expect(find.byType(CustomPaint), findsOneWidget, reason: entry.key);
        expect(find.byType(Text), findsNothing);
        final original = await _pixels(tester);
        for (final prior in seen) {
          expect(original, isNot(equals(prior)), reason: entry.key);
        }
        seen.add(original);
        for (final alias in {
          ...entry.value,
          '  ${entry.key.toUpperCase()}  ',
          entry.value.first.toUpperCase(),
          '${entry.key} 2',
          '${entry.value.first}_3',
        }) {
          await _show(tester, AgentBadge(alias));
          expect(await _pixels(tester), original, reason: alias);
        }
      }
    },
  );

  testWidgets(
    'software silhouettes keep holes and separate pieces at every placement',
    (tester) async {
      // Interior points in the source viewBox, away from antialiased contours.
      // Separate entries describe separate draw calls in paint order.
      const probes = <String, List<(List<Offset>, List<Offset>)>>{
        'Codex': [
          (
            [Offset(12, 5), Offset(12, 12), Offset(16, 18)],
            [
              Offset(8.4, 12),
              Offset(6.7, 8.8),
              Offset(15.5, 15.35),
              Offset(2, 2),
            ],
          ),
        ],
        'Claude Code': [
          (
            [
              Offset(12, 6),
              Offset(11, 13),
              Offset(1, 12),
              Offset(5, 19),
              Offset(16, 19),
            ],
            [
              Offset(6.75, 9.6),
              Offset(17.25, 9.6),
              Offset(12, 19),
              Offset(2, 7),
            ],
          ),
        ],
        'DSH': [
          (
            [Offset(9, 7), Offset(10, 19), Offset(21, 7)],
            [Offset(6, 13), Offset(20, 18), Offset(2, 4)],
          ),
        ],
        'Antigravity': [
          (
            [Offset(12, 4), Offset(9, 10), Offset(4, 18)],
            [Offset(12, 18), Offset(2, 9), Offset(19, 5)],
          ),
        ],
        'Pi': [
          (
            [Offset(3, 3), Offset(8, 14), Offset(4, 20)],
            [Offset(9, 9), Offset(15, 15), Offset(20, 20)],
          ),
          ([Offset(20, 20)], [Offset(9, 20), Offset(20, 4)]),
        ],
        'Hermes Agent': [
          ([Offset(9.417, 10.25)], [Offset(5, 5)]),
          ([Offset(8.092, 10.775)], [Offset(7, 10)]),
          (
            [Offset(15, 12), Offset(8, 7), Offset(19, 17)],
            [Offset(8, 13), Offset(1, 3)],
          ),
        ],
        'Qoder': [
          ([Offset(19, 13), Offset(14, 21)], [Offset(6, 9), Offset(11, 12)]),
          ([Offset(6, 9), Offset(11, 3)], [Offset(19, 13), Offset(11, 12)]),
        ],
        'Kimi Code': [
          ([Offset(22, 2)], [Offset(20, 5)]),
          ([Offset(4, 16), Offset(10, 8)], [Offset(22, 2), Offset(17, 10)]),
        ],
        'Cline': [
          (
            [Offset(12, 5), Offset(12, 14), Offset(5, 19)],
            [Offset(8, 13), Offset(16, 13), Offset(12, 2)],
          ),
          ([Offset(12, 2), Offset(12, 5)], [Offset(5, 3)]),
        ],
        'MiniMax Code': [
          (
            [Offset(6.5, 12), Offset(11.7, 10), Offset(17.4, 13)],
            [Offset(5, 12), Offset(13.5, 8), Offset(19, 12)],
          ),
        ],
        'GitHub Copilot': [
          (
            [Offset(12, 6), Offset(2, 14), Offset(8.9, 15)],
            [Offset(7, 8), Offset(16, 8), Offset(12, 15), Offset(2, 4)],
          ),
        ],
        'Kilo': [
          (
            [Offset(1, 10), Offset(6, 7), Offset(18, 17), Offset(22.8, 22.8)],
            [Offset(3, 3), Offset(12, 12), Offset(20, 20)],
          ),
        ],
        'OpenCode': [
          (
            [Offset(6, 12), Offset(12, 4), Offset(18, 10)],
            [Offset(12, 12), Offset(2, 3), Offset(21, 6)],
          ),
        ],
        'Cursor': [
          (
            [Offset(12, 3), Offset(7, 15), Offset(21, 15)],
            [Offset(12, 9), Offset(15, 13), Offset(3, 3)],
          ),
        ],
        'ZCode': [
          (
            [Offset(5, 5), Offset(12, 12), Offset(19, 19)],
            [Offset(5, 11), Offset(19, 13)],
          ),
        ],
      };
      expect(probes.keys, unorderedEquals(_families));
      for (final entry in probes.entries) {
        for (final size in [16.0, 18.0, 24.0]) {
          List<int>? face;
          for (final avatar in [true, false]) {
            await _show(
              tester,
              AgentBadge(entry.key, size: size, avatar: avatar),
            );
            final mark = find.descendant(
              of: find.byType(AgentBadge),
              matching: find.byType(CustomPaint),
            );
            final pattern = paints;
            for (final (solid, holes) in entry.value) {
              pattern.path(
                style: PaintingStyle.fill,
                includes: solid,
                excludes: holes,
              );
            }
            expect(mark, pattern, reason: entry.key);
            final pixels = await _pixels(tester);
            if (avatar) {
              face = pixels;
            } else {
              expect(pixels, face, reason: entry.key);
            }
          }
        }
      }
    },
  );

  testWidgets(
    'Qoder retains its two tones at 1x and both halves meet high contrast',
    (tester) async {
      for (final dark in [false, true]) {
        for (final high in [false, true, false]) {
          await _show(
            tester,
            const AgentBadge('Qoder', size: 16),
            tokens: RwTokens(dark: dark, highContrast: high),
          );
          final pixels = await _pixels(tester, pixelRatio: 1);
          final fill = _fill(tester);
          final left = _opaque(pixels[8 * 16 + 4]);
          final right = _opaque(pixels[8 * 16 + 11]);
          if (high) {
            expect(left, right);
            expect(contrastRatio(right, fill), greaterThanOrEqualTo(7));
          } else {
            final half = Color.lerp(fill, left, .5)!;
            expect(right.r, closeTo(half.r, .01));
            expect(right.g, closeTo(half.g, .01));
            expect(right.b, closeTo(half.b, .01));
          }
        }
      }
    },
  );

  testWidgets(
    'numbered installations keep one ordinal and one accessible name',
    (tester) async {
      for (final entry in _catalog.entries) {
        final id = entry.value.first.toUpperCase();
        for (final (name, number) in [
          (entry.key + ' 2', '2'),
          (id + '-3', '3'),
          (id + '_4', '4'),
          (id + '5', '5'),
          (id + ' #12', '12'),
          (id + ' (99)', '99'),
        ]) {
          await _show(tester, AgentBadge(name, size: 16, announce: true));
          expect(find.byType(CustomPaint), findsOneWidget, reason: name);
          expect(find.text(number), findsOneWidget, reason: name);
          expect(find.bySemanticsLabel(name), findsOneWidget);
          expect(find.bySemanticsLabel(number), findsNothing);
          final badge = tester.getRect(find.byType(AgentBadge));
          final ordinal = tester.getRect(find.text(number));
          expect(ordinal.right, lessThanOrEqualTo(badge.right + 4.001));
          expect(ordinal.bottom, lessThanOrEqualTo(badge.bottom + 3.001));
        }
      }
    },
  );

  testWidgets(
    'the Pi ordinal fits every surface and is omitted beside its label',
    (tester) async {
      for (final size in [16.0, 19.0, 28.0, 34.0]) {
        await _show(tester, AgentBadge('Pi 2', size: size, announce: true));
        expect(tester.getSize(find.byType(AgentBadge)), Size.square(size));
        expect(find.text('2'), findsOneWidget);
        expect(find.bySemanticsLabel('Pi 2'), findsOneWidget);
        expect(find.bySemanticsLabel('2'), findsNothing);
        final badge = tester.getRect(find.byType(AgentBadge));
        final number = tester.getRect(find.text('2'));
        expect(number.right, lessThanOrEqualTo(badge.right + 4));
        expect(number.bottom, lessThanOrEqualTo(badge.bottom + 3));
      }
      await _show(tester, const AgentBadge('Pi 2'));
      expect(find.text('2'), findsNothing);
      expect(find.bySemanticsLabel('Pi 2'), findsNothing);
      await _show(
        tester,
        const AgentBadge('Pi 2', offline: true, announce: true),
      );
      expect(find.bySemanticsLabel('Pi 2，离线'), findsOneWidget);
      for (final label in [
        'Pi 0',
        'Pi 02',
        'Pi 222',
        'Pi 2 Lab',
        'Claude 3',
        'Research 2',
        'DeepSeek V3',
        'Codex 2.1',
        'Microsoft Copilot',
        'Agent',
        'agent.exe',
      ]) {
        await _show(tester, AgentBadge(label, announce: true));
        expect(find.byType(CustomPaint), findsNothing, reason: label);
        expect(find.byType(Text), findsOneWidget, reason: label);
        expect(find.bySemanticsLabel(label), findsOneWidget);
      }
    },
  );

  testWidgets(
    'unknown labels use two Unicode initials, full-name hue or an unlabeled dot',
    (tester) async {
      const initials = {
        '星河 2': '星2',
        '𐐀 host': '𐐀H',
        'ßeta code': 'SC',
        '代理人 １２': '代１',
        'My-host': 'MH',
        'My-hub': 'MH',
        '<svg> & host': 'SH',
        'DeepSeek V3': 'DV',
        'Generic Client': 'GC',
      };
      final colors = <String, Color>{};
      for (final entry in initials.entries) {
        await _show(tester, AgentBadge(entry.key));
        final text = tester.widget<Text>(find.text(entry.value));
        colors[entry.key] = text.style!.color!;
        expect(
          contrastRatio(colors[entry.key]!, _fill(tester)),
          greaterThanOrEqualTo(4.5),
        );
      }
      expect(colors['My-host'], isNot(colors['My-hub']));
      for (final label in ['', ' --- ', '☂️']) {
        await _show(tester, AgentBadge(label, announce: true));
        expect(find.byType(Text), findsNothing);
        expect(await _contrast(tester), greaterThanOrEqualTo(4.5));
        if (label.isEmpty)
          expect(find.bySemanticsLabel('Agent'), findsOneWidget);
      }
    },
  );

  testWidgets(
    'canonical Latin spelling variants keep the same initials and tint',
    (tester) async {
      for (final pair in const [
        ('Étoile Lab', 'E\u0301toile Lab'),
        ('Ångström', 'A\u030angstro\u0308m'),
        ('Živa', 'Z\u030civa'),
      ]) {
        await _show(tester, AgentBadge(pair.$1));
        final composed = tester.widget<Text>(find.byType(Text));
        await _show(tester, AgentBadge(pair.$2));
        final alternate = tester.widget<Text>(find.byType(Text));
        expect(alternate.data, composed.data);
        expect(alternate.style!.color, composed.style!.color);
      }
    },
  );

  testWidgets(
    'high contrast handles mid-tone overrides and an offline installation',
    (tester) async {
      final tokens = RwTokens(
        highContrast: true,
        appearance: const {
          'light': {'accent': '#888888'},
        },
      );
      const gray = Color(0xff777777);
      for (final label in ['Pi', 'ZCode', 'Other Host', '']) {
        await _show(tester, AgentBadge(label, surface: gray), tokens: tokens);
        if (label == 'Other Host') {
          final ink = tester.widget<Text>(find.byType(Text)).style!.color!;
          expect(contrastRatio(ink, _fill(tester)), greaterThanOrEqualTo(7));
        } else {
          expect(await _contrast(tester), greaterThanOrEqualTo(7));
        }
      }
      await _show(
        tester,
        const AgentBadge(
          'Pi 2',
          size: 34,
          announce: true,
          offline: true,
          surface: gray,
        ),
        tokens: tokens,
      );
      final numeral = tester.widget<Text>(find.text('2')).style!.color!;
      final decoration =
          tester
                  .widget<DecoratedBox>(
                    find.ancestor(
                      of: find.text('2'),
                      matching: find.byType(DecoratedBox),
                    ),
                  )
                  .decoration
              as BoxDecoration;
      expect(
        contrastRatio(numeral, decoration.color!),
        greaterThanOrEqualTo(7),
      );
      expect(numeral.r, numeral.g);
      expect(numeral.g, numeral.b);
    },
  );

  testWidgets(
    'runtime light to dark to light repaints every badge and restores pixels',
    (tester) async {
      final dark = RwTokens(dark: true);
      for (final label in [..._families, 'Pi 2', '示例 Agent', '']) {
        final badge = AgentBadge(label, size: 34);
        await _show(tester, badge);
        final light = await _pixels(tester);
        final lightFill = _fill(tester);
        await _show(tester, badge, tokens: dark);
        expect(
          _fill(tester).computeLuminance(),
          lessThan(lightFill.computeLuminance()),
          reason: label,
        );
        expect(await _pixels(tester), isNot(equals(light)), reason: label);
        await _show(tester, badge);
        expect(await _pixels(tester), light, reason: label);
      }
    },
  );

  testWidgets(
    'custom canvas and local surface polarity override the requested mode',
    (tester) async {
      final inverted = RwTokens(
        appearance: const {
          'light': {'background': '#131d1e'},
        },
      );
      final bright = RwTokens(
        dark: true,
        appearance: const {
          'dark': {'background': '#f8fcfb'},
        },
      );
      for (final label in _families) {
        await _show(tester, AgentBadge(label), tokens: inverted);
        final dark = _fill(tester);
        await _show(tester, AgentBadge(label), tokens: bright);
        expect(
          _fill(tester).computeLuminance(),
          greaterThan(dark.computeLuminance()),
        );
        await _show(
          tester,
          AgentBadge(label, surface: inverted.l1),
          tokens: bright,
        );
        expect(_fill(tester).computeLuminance(), lessThan(.18));
        expect(await _contrast(tester), greaterThanOrEqualTo(4.5));
      }
    },
  );

  testWidgets(
    'high contrast and offline preserve readable glyphs on active and neutral surfaces',
    (tester) async {
      for (final dark in [false, true]) {
        for (final preset in ['glacier', 'tide']) {
          final tokens = RwTokens(
            dark: dark,
            highContrast: true,
            appearance: {'preset': preset},
          );
          for (final label in [..._families, '']) {
            for (final offline in [false, true]) {
              await _show(
                tester,
                AgentBadge(
                  label,
                  offline: offline,
                  surface: offline ? tokens.l1 : tokens.active,
                ),
                tokens: tokens,
              );
              expect(
                await _contrast(tester, gray: offline),
                greaterThanOrEqualTo(7),
                reason: '$label $preset dark=$dark offline=$offline',
              );
            }
          }
          for (final label in ['Other Host', 'My-hub', '示例 Agent']) {
            await _show(
              tester,
              AgentBadge(label, surface: tokens.active),
              tokens: tokens,
            );
            final ink = tester.widget<Text>(find.byType(Text)).style!.color!;
            expect(
              contrastRatio(ink, _fill(tester)),
              greaterThanOrEqualTo(7),
              reason: label,
            );
          }
        }
      }
    },
  );

  testWidgets(
    'compact controls, recent rows and the brand keep their layout footprints',
    (tester) async {
      for (final size in [15.0, 16.0, 17.0, 18.0, 19.0, 21.0, 28.0, 34.0]) {
        await _show(tester, AgentBadge('DSH', size: size, avatar: size >= 30));
        expect(tester.getSize(find.byType(AgentBadge)), Size.square(size));
        expect(await _contrast(tester), greaterThanOrEqualTo(4.5));
      }
      for (final width in [22.0, 24.0, 28.0, 34.0, 38.0]) {
        await _show(
          tester,
          RovewireMark(width: width, color: const Color(0xff0f766e)),
        );
        expect(
          tester.getSize(find.byType(RovewireMark)),
          Size(width, (width * 157 / 208).roundToDouble()),
        );
        final pixels = await _pixels(tester);
        expect(pixels, contains(0x0f766eff));
        expect(pixels, contains(0));
      }
    },
  );
}
