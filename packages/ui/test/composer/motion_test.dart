import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/composer/panels.dart';
import 'package:rovewire_ui/src/design/components.dart';

import 'fixtures.dart';
import 'harness.dart';

final reveal = find.byType(ComposerReveal);

double opacity(WidgetTester tester) => tester
    .widget<Opacity>(
      find.descendant(of: reveal, matching: find.byType(Opacity)).first,
    )
    .opacity;

void main() {
  testWidgets(
    'continuous completions interrupt exit without resizing or restarting the editor',
    (tester) async {
      final h = Harness(tester)..reducedMotion = false;
      h.handler = (_, body) async => {
        'supported': true,
        'candidates': [
          {'id': body['query']},
        ],
      };
      await h.render();
      final timing = tester.element(h.box).rw;
      final frame = tester.getRect(h.box);
      final anchor = find
          .descendant(
            of: find.byType(ComposerAnchor),
            matching: find.byType(OverlayPortal),
          )
          .first;
      bool hasOverlay() =>
          tester.widget<OverlayPortal>(anchor).controller.isShowing;
      expect(hasOverlay(), isFalse);
      await tester.showKeyboard(h.input);
      Future<void> edit(String text) async {
        tester.testTextInput.updateEditingValue(
          TextEditingValue(
            text: text,
            selection: TextSelection.collapsed(offset: text.length),
          ),
        );
        await tester.pump();
        await tester.pump();
      }

      await edit('@a');
      expect(hasOverlay(), isTrue);
      final menuSize = tester.getSize(reveal);
      final first = tester.state(reveal);
      expect(opacity(tester), 0);
      await tester.pump(timing.fast * .35);
      final entering = opacity(tester);
      expect(entering, inExclusiveRange(0, 1));
      await edit('@ab');
      expect(tester.state(reveal), same(first));
      expect(opacity(tester), entering);
      expect(tester.getSize(reveal), menuSize);
      await tester.pump(timing.fast);
      expect(opacity(tester), 1);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pump();
      expect(find.byType(PanelRow).hitTestable(), findsNothing);
      await tester.pump(timing.exit * .35);
      final leaving = opacity(tester);
      expect(leaving, inExclusiveRange(0, 1));
      await edit('@ac');
      expect(opacity(tester), closeTo(leaving, .001));
      await tester.pump(timing.fast);
      expect(opacity(tester), 1);
      expect(tester.getRect(h.box), frame);
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      expect(reveal, findsNothing);
      expect(hasOverlay(), isFalse);
      expect(h.controller.text, '@ac ');
      expect(h.focus.hasFocus, isTrue);
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'system or app reduction snaps a menu without reading its catalog again',
    (tester) async {
      final h = Harness(tester)..reducedMotion = false;
      h.handler = (_, _) async => {
        'result': {'value': policy},
      };
      final control = find.byTooltip('权限预设 · 允许编辑工作区');
      await h.render();
      final timing = tester.element(h.box).rw;
      for (final fromSystem in [false, true]) {
        h
          ..reducedMotion = false
          ..systemReduced = false;
        await h.render();
        final reads = h.calls.length;
        await tester.tap(control);
        await tester.pump();
        await tester.pump();
        await tester.pump(timing.fast * .25);
        expect(opacity(tester), inExclusiveRange(0, 1));
        final state = tester.state(reveal);
        h
          ..systemReduced = fromSystem
          ..reducedMotion = !fromSystem;
        await h.render(settle: false);
        expect(tester.state(reveal), same(state));
        expect(opacity(tester), 1);
        expect(h.calls.length, reads + 1);
        expect(find.text('只读'), findsOneWidget);
        await tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await tester.pump();
        expect(reveal, findsNothing);
        expect(h.writes, isEmpty);
      }
    },
  );

  testWidgets(
    'the interaction panel decelerates in place and preserves the active answer on motion changes',
    (tester) async {
      final h = Harness(tester, snapshot: session(pending: [question]))
        ..reducedMotion = false;
      await h.render(settle: false);
      final timing = tester.element(reveal).rw;
      final rect = tester.getRect(reveal);
      expect(opacity(tester), 0);
      await tester.pump(timing.panel * .25);
      expect(tester.getRect(reveal), rect);
      expect(opacity(tester), inExclusiveRange(.5, 1));
      await tester.enterText(h.input, '保留输入');
      await tester.pump();
      final editor = tester.state<EditableTextState>(find.byType(EditableText));
      h.reducedMotion = true;
      await h.render(settle: false);
      expect(opacity(tester), 1);
      expect(
        tester.state<EditableTextState>(find.byType(EditableText)),
        same(editor),
      );
      expect(editor.widget.focusNode.hasFocus, isTrue);
      expect(editor.widget.controller.text, '保留输入');
      h.reducedMotion = false;
      await h.render(settle: false);
      expect(opacity(tester), 1);
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'the solid send control uses one shared press response and never resizes the dock',
    (tester) async {
      final h = Harness(tester)..reducedMotion = false;
      await h.render();
      await h.type('发送一次');
      final timing = tester.element(h.box).rw;
      final frame = tester.getRect(h.box);
      final area = tester.getSize(h.send);
      final action = tester.widget<RwAction>(
        find.descendant(of: h.send, matching: find.byType(RwAction)),
      );
      expect(action.scale && action.ripple, isTrue);
      final touch = await tester.startGesture(tester.getCenter(h.send));
      await tester.pump();
      await tester.pump(timing.press);
      expect(h.writes, isEmpty);
      expect(tester.getRect(h.box), frame);
      expect(tester.getSize(h.send), area);
      await touch.up();
      await tester.pump();
      await tester.pump(timing.release);
      expect(h.writes.single.op, 'submit');
      expect(tester.getRect(h.box), frame);
      expect(tester.getSize(h.send), area);
    },
  );
}
