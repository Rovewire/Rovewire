import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'package:rovewire_ui/src/core/storage.dart' show ClientPreferences;
import 'package:rovewire_ui/src/settings/settings.dart';

import '../support/hub.dart';
import 'support.dart';

const _key = 'agentCompletionNotification';

void main() {
  test('missing or unknown completion preferences default to unfocused', () {
    for (final prefs in <Json>[
      {},
      {_key: null},
      {_key: true},
      {_key: 'unknown'},
    ]) {
      final data = SettingsData.fromJson({}, {}, prefs);
      expect(data.agentCompletionNotification, 'unfocused');
    }
  });

  testWidgets('desktop saves only this preference and restores it on reopen', (
    t,
  ) async {
    await resize(t);
    const prior = {'mode': 'dark', 'closeBehavior': 'tray'};
    final store = MemoryStore();
    store.data[ClientPreferences.slot] = jsonEncode(prior);

    Future<WorkbenchRuntime> open() async {
      final runtime = WorkbenchRuntime(
        localAgents: localAgents,
        channel: Hub(),
        storage: store,
      );
      late VoidCallback settings;
      await t.pumpWidget(
        RovewireApp(
          runtime: runtime,
          desktopBar: (_, actions) {
            settings = actions.settings;
            return const SizedBox(height: 36);
          },
        ),
      );
      await t.pumpAndSettle();
      settings();
      await t.pumpAndSettle();
      await click(t, '消息与通知');
      expect(find.text('Agent 工作完成'), findsOneWidget);
      return runtime;
    }

    final first = await open();
    await click(t, '仅非焦点通知');
    await click(t, '经常通知');
    expect(first.preferences.value, {...prior, _key: 'always'});
    await t.pumpWidget(const SizedBox.shrink());
    await t.pumpAndSettle();

    final restored = await open();
    expect(find.text('经常通知'), findsOneWidget);
    await click(t, '经常通知');
    await click(t, '不通知');
    expect(restored.preferences.value, {...prior, _key: 'never'});
    await click(t, '不通知');
    await click(t, '仅非焦点通知');
    expect(jsonDecode(store.data[ClientPreferences.slot]!), {
      ...prior,
      _key: 'unfocused',
    });
    await t.pumpWidget(const SizedBox.shrink());
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
  });

  testWidgets('narrow desktop search, save failure and retry stay local', (
    t,
  ) async {
    final h = Harness()
      ..desktop = true
      ..online = false
      ..reduce = true
      ..prefs = {
        _key: 'legacy',
        'appearance': {'size': 20},
      };
    await resize(t, width: 390, height: 844);
    await h.show(t);
    await t.enterText(find.byType(EditableText).first, '非焦点');
    await t.pumpAndSettle();
    await click(t, 'Agent 工作完成');
    h.handler = (_, _) async => throw const ClientFailure('storage');
    await click(t, '仅非焦点通知');
    await click(t, '不通知');
    expect(find.textContaining('未能保存偏好'), findsOneWidget);
    expect(find.text('仅非焦点通知'), findsOneWidget);
    expect(h.calls.single.$1, 'preferences');
    expect(h.calls.single.$2, {_key: 'never'});
    h.handler = null;
    await click(t, '仅非焦点通知');
    await click(t, '不通知');
    await h.show(t);
    expect(find.text('不通知'), findsOneWidget);
    expect(find.textContaining('未能保存偏好'), findsNothing);
    expect(t.takeException(), isNull);
  });

  testWidgets('non-desktop clients have no notification page or search hit', (
    t,
  ) async {
    final h = Harness()..prefs = {_key: 'always'};
    await resize(t);
    await h.show(t, page: 'notifications');
    expect(find.text('消息与通知'), findsNothing);
    expect(find.text('Agent 工作完成'), findsNothing);
    await t.enterText(find.byType(EditableText).first, '通知');
    await t.pumpAndSettle();
    expect(find.text('消息与通知'), findsNothing);
    expect(find.text('Agent 工作完成'), findsNothing);
    expect(h.calls, isEmpty);
  });
}
