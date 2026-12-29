import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'fixtures.dart';
import 'harness.dart';

void main() {
  testWidgets(
    'seven native choices switch to four without translation, merging or renaming the wire ID',
    (t) async {
      final h = Harness(t)..size = const Size(489, 611);
      final first = <Json>[
        {
          'id': 'manual',
          'label': 'manual',
          'description': 'on-request',
          'selectable': true,
        },
        {'id': 'acceptEdits', 'label': 'acceptEdits', 'selectable': true},
        for (var i = 2; i <= 6; i++)
          {'id': 'profile/$i', 'label': '审核 $i', 'selectable': true},
      ];
      final second = <Json>[
        {
          'id': 'custom',
          'label': 'Custom',
          'description':
              'Current sandbox and approval settings do not match a preset.',
          'selectable': false,
        },
        {'id': 'mode-locked', 'label': '隔离', 'selectable': false},
        {'id': 'local:allow.a', 'label': '跟随工具', 'selectable': true},
        {'id': 'host:allow.b', 'label': '跟随工具', 'selectable': true},
      ];
      var policy = <String, dynamic>{
        'live': true,
        'current': 'manual',
        'items': first,
      };
      h.raw = session(
        key: 'claude',
        patch: {'host': 'claude-code', 'permissions': policy},
      );
      h.handler = (op, body) async => body['action'] == 'catalog'
          ? {
              'result': {'value': policy},
            }
          : {
              ...accepted,
              'snapshot': {
                ...h.raw,
                'permissions': {...policy, 'current': body['id']},
              },
            };
      await h.render();
      await h.tap(find.byTooltip('权限预设 · manual'));
      expect(find.text('acceptEdits'), findsOneWidget);
      expect(find.text('on-request'), findsOneWidget);
      expect(find.text('审核 6'), findsOneWidget);
      expect(find.text('审核 7'), findsNothing);
      policy = {'live': true, 'current': 'custom', 'items': second};
      h.raw = session(
        key: 'custom',
        patch: {'host': 'dsh', 'permissions': policy},
      );
      await h.render();
      expect(find.text('审核 6'), findsNothing);
      await h.tap(find.byTooltip('权限预设 · Custom'));
      expect(
        find.text(
          'Current sandbox and approval settings do not match a preset.',
        ),
        findsOneWidget,
      );
      expect(find.text('审核 6'), findsNothing);
      await h.click('隔离');
      expect(h.writes, isEmpty);
      expect(find.text('跟随工具'), findsNWidgets(2));
      expect(find.text('local:allow.a'), findsOneWidget);
      expect(find.text('host:allow.b'), findsOneWidget);
      final choice = find.text('host:allow.b');
      await t.ensureVisible(choice);
      await t.pumpAndSettle();
      await h.tap(choice);
      expect(h.writes.single.body, {
        'action': 'select',
        'scope': 'session',
        'confirm': true,
        'id': 'host:allow.b',
      });
      expect(t.takeException(), isNull);
    },
  );
}
