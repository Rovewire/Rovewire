import 'dart:async';
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/settings.dart';
import 'support.dart';

void main() {
  testWidgets(
    'wide and narrow menu, search, drill-in and return retain the query',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 844);
      await h.show(t);
      expect(find.text('管理工作台偏好和本机服务'), findsNothing);
      await click(t, '外观');
      expect(find.text('颜色模式'), findsOneWidget);
      expect(find.text('返回工作台'), findsNothing);
      h.key.currentState!.focusSearch();
      await t.pumpAndSettle();
      await t.enterText(find.byType(TextField).first, '字体');
      await t.pumpAndSettle();
      expect(find.text('等宽字体'), findsOneWidget);
      await t.testTextInput.receiveAction(TextInputAction.search);
      await t.pumpAndSettle();
      expect(find.text('文字与布局'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(find.text('字体'), findsWidgets);
      expect(find.text('返回工作台'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(find.text('字体'), findsNothing);
      expect(h.closed, 0);
      await resize(t, width: 781);
      await t.pumpAndSettle();
      expect(find.text('颜色模式'), findsOneWidget);
      await click(t, '常规');
      await click(t, '1/1 已连接');
      expect(find.text('运行环境'), findsOneWidget);
      await t.tap(find.byTooltip('返回设置'));
      await t.pumpAndSettle();
      await click(t, '0 个文件');
      expect(find.text('收发箱'), findsOneWidget);
      expect(t.takeException(), isNull);
    },
  );

  testWidgets(
    'every available page renders in both brightnesses, near breakpoint and enlarged compact view',
    (t) async {
      final h = Harness();
      for (final width in [1200.0, 810.0, 780.0, 390.0]) {
        await resize(t, width: width, height: width == 390 ? 844 : 760);
        for (final dark in [true, false]) {
          h.dark = dark;
          h.high = width == 780;
          h.reduce = width == 390;
          h.prefs = {
            'appearance': {'size': width == 390 || width == 810 ? 20 : 15},
          };
          await h.show(t);
          for (final page in [
            'general',
            'appearance',
            'shortcuts',
            'workspaces',
            'agents',
            'adapters',
            'pairing',
          ]) {
            h.key.currentState!.navigate(page);
            await t.pumpAndSettle();
            expect(h.key.currentState!.page, page);
            expect(t.takeException(), isNull, reason: '$width $dark $page');
          }
        }
      }
    },
  );

  testWidgets(
    'general preferences are partial, failure keeps old data and exit has a separate local callback',
    (t) async {
      final h = Harness();
      var exits = 0;
      await resize(t);
      await h.show(t);
      expect(find.text('关闭窗口时'), findsNothing);
      expect(find.text('退出 Rovewire'), findsNothing);
      h.desktop = true;
      h.exit = () async {
        exits++;
      };
      await h.show(t);
      await click(t, '每次询问');
      await click(t, '收进托盘');
      expect(h.calls.single.$1, 'preferences');
      expect(h.prefs, {'closeBehavior': 'tray'});
      await h.show(t);
      h.handler = (_, _) async => throw const ClientFailure('storage');
      await click(t, '工作区 → 会话');
      await click(t, 'Agent → 工作区 → 会话');
      expect(h.calls.last.$2, {'grouping': 'agent-workspace'});
      expect(find.textContaining('保留原设置'), findsOneWidget);
      expect(find.text('工作区 → 会话'), findsOneWidget);
      await click(t, '退出');
      expect(exits, 1);
      expect(h.calls, hasLength(2));
    },
  );

  testWidgets(
    'theme modes, custom schemes, presets, density, backup and restore submit typed patches',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'appearance');
      await click(t, '深色');
      expect(h.calls.last.$2, {'mode': 'dark'});
      h.dark = true;
      await h.show(t, page: 'appearance');
      final field = find.byType(TextField).at(1);
      await t.enterText(field, 'Ff8833');
      await t.testTextInput.receiveAction(TextInputAction.done);
      await t.pumpAndSettle();
      expect(h.prefs['appearance']['dark']['accent'], '#ff8833');
      expect(h.prefs['appearance']['light'], isEmpty);
      await h.show(t, page: 'appearance');
      await click(t, '保存');
      expect(h.prefs['savedTheme']['appearance']['dark']['accent'], '#ff8833');
      await h.show(t, page: 'appearance');
      await click(t, '青碧');
      expect(h.prefs['appearance']['preset'], 'tide');
      expect(h.prefs['appearance']['dark'], isEmpty);
      await h.show(t, page: 'appearance');
      await click(t, '15 px');
      await click(t, '20 px');
      expect(h.prefs['appearance']['size'], 20);
      await h.show(t, page: 'appearance');
      await click(t, '恢复默认');
      expect(h.prefs['mode'], 'system');
      expect(h.prefs['appearance']['size'], 15);
      await h.show(t, page: 'appearance');
      await click(t, '恢复');
      expect(h.prefs['appearance']['dark']['accent'], '#ff8833');
    },
  );

  testWidgets(
    'late theme imports never replace intervening changes or a different page',
    (t) async {
      final h = Harness();
      final pending = Completer<String?>();
      h.importTheme = () => pending.future;
      await resize(t);
      await h.show(t, page: 'appearance');
      await click(t, '导入');
      await click(t, '恢复默认');
      pending.complete(ThemeProfile.preferences({'mode': 'dark'}).encode());
      await t.pumpAndSettle();
      expect(h.calls, hasLength(1));
      expect(h.prefs['mode'], 'system');
      h.importTheme = () async => 'wrong';
      await h.show(t, page: 'appearance');
      await click(t, '导入');
      expect(find.textContaining('无法识别主题'), findsOneWidget);
      h.importTheme = () async => '中' * 6000;
      await h.show(t, page: 'appearance');
      await click(t, '导入');
      expect(find.textContaining('主题文件过大'), findsOneWidget);
      final later = Completer<String?>();
      h.importTheme = () => later.future;
      await h.show(t, page: 'appearance');
      await click(t, '导入');
      await click(t, '常规');
      later.complete(ThemeProfile.preferences({'mode': 'light'}).encode());
      await t.pumpAndSettle();
      expect(h.calls, hasLength(1));
    },
  );

  testWidgets(
    'only current managed pages and live environment match searches',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t);
      await t.enterText(find.byType(TextField).first, '设备 Windows');
      await t.pumpAndSettle();
      expect(find.text('连接与诊断'), findsNWidgets(2));
      h.view = {'agents': {}, 'environment': 'darwin'};
      await h.show(t);
      expect(find.text('没有匹配的设置'), findsOneWidget);
      await t.enterText(find.byType(TextField).first, '');
      await t.pumpAndSettle();
      expect(find.text('适配器更新'), findsNothing);
      expect(find.text('配对与连接'), findsNothing);
      expect(find.text('工作区'), findsNothing);
      expect(find.text('Agent 与连接'), findsNothing);
    },
  );

  testWidgets(
    'keyboard can focus search immediately after opening settings and exit via Escape',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t);
      await t.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await t.sendKeyEvent(LogicalKeyboardKey.keyK);
      await t.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await t.pumpAndSettle();
      expect(
        t.widget<TextField>(find.byType(TextField).first).focusNode!.hasFocus,
        isTrue,
      );
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(h.closed, 1);
    },
  );
  testWidgets(
    'appearance zoom disables both limits and persists only the changed zoom',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 650);
      for (final edge in [.8, 1.5]) {
        h.prefs = {'zoom': edge};
        await h.show(t, page: 'appearance');
        final disabled = find.byTooltip(edge == .8 ? '缩小' : '放大');
        final enabled = find.byTooltip(edge == .8 ? '放大' : '缩小');
        await t.ensureVisible(enabled);
        await t.pumpAndSettle();
        expect(
          t
              .widget<RwIconButton>(
                find.ancestor(
                  of: disabled,
                  matching: find.byType(RwIconButton),
                ),
              )
              .onPressed,
          isNull,
        );
        await t.tap(enabled);
        await t.pumpAndSettle();
        expect(h.calls.last.$2, {'zoom': edge == .8 ? .9 : 1.4});
      }
    },
  );
}
