import 'dart:async';
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'support.dart';

void main() {
  testWidgets(
    'cancel is independent from pending connect and retry has one error surface',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 720);
      final started = Completer<Json>(), cancel = Completer<Json>();
      Future<void> render([Json extra = const {}]) async {
        h.view = {
          ...status,
          'agents': {},
          'connections': {
            ...managed,
            'installations': [
              {
                ...installed,
                'agent': 'dsh',
                'label': 'DSH',
                'selected': false,
                'enabled': false,
                'connected': false,
                ...extra,
              },
            ],
          },
        };
        await h.show(t, page: 'agents');
      }

      h.handler = (_, body) async => switch (body['action']) {
        'connect' => started.future,
        'cancel' => cancel.future,
        'offline' => throw const ClientFailure('invalid_request'),
        _ => <String, dynamic>{},
      };
      await render();
      await click(t, '连接');
      await render({'phase': 'start'});
      expect(find.text('正在启动 DSH 并加载插件…'), findsOneWidget);
      await click(t, '取消');
      expect(h.calls.last.$2, {'action': 'cancel', 'id': 'installation-1'});
      expect(find.text('正在取消连接…'), findsOneWidget);
      expect(find.text('取消'), findsNothing);
      await render({'phase': 'cancelling'});
      cancel.complete({});
      await t.pumpAndSettle();
      expect(find.text('取消'), findsNothing);
      started.completeError(const ClientFailure('cancelled'));
      await render();
      expect(find.text('正在取消连接…'), findsNothing);
      expect(find.text('连接'), findsOneWidget);
      await click(t, '离线导入');
      const message = '无法处理本次操作，请检查所选内容。';
      expect(find.text(message), findsOneWidget);
      await render({'error': 'invalid_request'});
      expect(find.text(message), findsOneWidget);
      await render();
      expect(find.text(message), findsNothing);
      await click(t, '连接');
      expect(h.calls.where((v) => v.$2['action'] == 'connect'), hasLength(2));
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'workspace revocation requires a live unchanged grant and keeps unrelated files',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 720);
      await h.show(t, page: 'workspaces');
      await click(t, '添加工作区');
      expect(h.calls.single.$2, {'action': 'workspace'});
      await t.tap(find.byTooltip('移除工作区 D:/Demo/航线规划'));
      await t.pumpAndSettle();
      expect(find.textContaining('原文件和会话将保留'), findsOneWidget);
      h.view = {
        ...status,
        'connections': {
          ...managed,
          'directories': [
            {...grant, 'path': 'D:/Demo/other'},
          ],
        },
      };
      await h.show(t, page: 'workspaces');
      expect(find.text('确认移除'), findsNothing);
      expect(h.calls, hasLength(1));
      await t.tap(find.byTooltip('移除工作区 D:/Demo/other'));
      await t.pumpAndSettle();
      await click(t, '确认移除');
      expect(h.calls.last.$2, {'action': 'remove', 'id': 'directory'});
      h.workspaceBusy = true;
      await h.show(t, page: 'workspaces');
      await click(t, '添加工作区');
      expect(h.calls, hasLength(2));
    },
  );

  testWidgets(
    'manual scan, offline import and wait for switching use installation IDs and safe errors',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 560);
      Json view(Json row) => {
        ...status,
        'connections': {
          ...managed,
          'installations': [row],
          'adapters': {'rows': [], 'configured': true},
        },
      };
      h.view = view({
        ...installed,
        'connected': false,
        'selected': false,
        'enabled': false,
      });
      h.handler = (_, payload) async {
        if (payload['action'] == 'offline')
          throw const ClientFailure(
            'invalid_package',
            details: {'message': 'provider private output'},
          );
        return {};
      };
      await h.show(t, page: 'agents');
      expect(h.calls.single.$2, {'action': 'scan'});
      await click(t, '手动添加');
      expect(h.calls.last.$2, {'action': 'add'});
      await click(t, '离线导入');
      expect(h.calls.last.$2, {'action': 'offline', 'id': 'installation-1'});
      expect(find.textContaining('index.json'), findsOneWidget);
      expect(find.textContaining('index-arm64.json'), findsOneWidget);
      expect(find.textContaining('private'), findsNothing);
      await click(t, '连接');
      expect(h.calls.last.$2, {'action': 'connect', 'id': 'installation-1'});
      h.view = view({...installed, 'phase': 'wait_confirmation'});
      await h.show(t, page: 'agents');
      await click(t, '继续切换');
      expect(h.calls.last.$2, {'action': 'confirm', 'id': 'installation-1'});
      await click(t, '取消');
      expect(h.calls.last.$2, {'action': 'cancel', 'id': 'installation-1'});
      h.view = view({
        ...installed,
        'ignored': true,
        'connected': false,
        'enabled': false,
      });
      await h.show(t, page: 'agents');
      await click(t, '恢复');
      expect(h.calls.last.$2, {'action': 'restore', 'id': 'installation-1'});
      h.view = view({...installed, 'missing': true, 'connected': false});
      await h.show(t, page: 'agents');
      expect(find.text('连接'), findsNothing);
      await click(t, '忽略');
      expect(h.calls.last.$2, {'action': 'ignore', 'id': 'installation-1'});
    },
  );

  testWidgets(
    'installation switch invalidates open disable prompt, and new target is confirmed independently',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'agents');
      expect(find.text('3 个工作区 · 4 个会话'), findsOneWidget);
      expect(find.text('添加工作区'), findsNothing);
      expect(
        t.getCenter(find.text('同步工作区')).dy,
        closeTo(t.getCenter(find.text('停用')).dy, 1),
      );
      expect(
        t.getCenter(find.text('手动添加')).dy,
        closeTo(t.getCenter(find.text('重新扫描')).dy, 1),
      );
      await click(t, '停用');
      expect(find.text('确认停用'), findsOneWidget);
      h.view = {
        ...status,
        'connections': {
          ...managed,
          'installations': [
            {...installed, 'id': 'second'},
          ],
        },
      };
      await h.show(t, page: 'agents');
      expect(find.text('确认停用'), findsNothing);
      expect(h.calls, hasLength(1));
      await click(t, '停用');
      await click(t, '确认停用');
      expect(h.calls.last.$2, {'action': 'disable', 'id': 'second'});
      h.view = {
        ...status,
        'connections': {
          ...managed,
          'installations': [
            {...installed, 'enabled': false, 'connected': false},
          ],
        },
      };
      await h.show(t, page: 'agents');
      await click(t, '启用');
      expect(h.calls.last.$2, {'action': 'enable', 'id': 'installation-1'});
    },
  );

  testWidgets(
    'adapters use the advertised rollback version and bind package removal to selected installation',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'adapters');
      expect(h.calls, isEmpty);
      await click(t, '全部更新');
      expect(h.calls.last.$2, {'action': 'update', 'id': 'all'});
      await click(t, '更新至 3.0');
      expect(h.calls.last.$2, {'action': 'update', 'id': 'codex'});
      await click(t, '回滚');
      expect(find.textContaining('回滚到 1.0'), findsOneWidget);
      h.view = {
        ...status,
        'connections': {
          ...managed,
          'adapters': {
            'rows': [
              {...adapter, 'rollback': '0.9'},
            ],
            'configured': false,
          },
        },
      };
      await h.show(t, page: 'adapters');
      expect(find.text('确认回滚'), findsNothing);
      await click(t, '回滚');
      await click(t, '确认回滚');
      expect(h.calls.last.$2, {'action': 'rollback', 'id': 'installation-1'});
      h.handler = (_, _) async => {'cache': 'retained', 'removed': 2};
      await click(t, '移除适配器');
      await click(t, '确认移除适配器');
      expect(find.textContaining('已清理 2 个缓存包'), findsOneWidget);
      expect(h.calls.last.$2, {
        'action': 'remove-adapter',
        'id': 'installation-1',
      });
      h.online = false;
      await h.show(t, page: 'adapters');
      await click(t, '回滚');
      expect(find.text('确认回滚'), findsNothing);
      expect(h.calls, hasLength(4));
    },
  );

  testWidgets(
    'on-demand refresh respects reconnect, capability and stale failures',
    (t) async {
      final h = Harness()..online = false;
      final pending = Completer<Json>();
      h.handler = (_, body) async =>
          body['action'] == 'scan' ? pending.future : <String, dynamic>{};
      await resize(t);
      await h.show(t, page: 'agents');
      expect(h.calls, isEmpty);
      h.online = true;
      await h.show(t, page: 'agents');
      expect(h.calls.single.$2, {'action': 'scan'});
      h.view = {
        ...status,
        'instance': 'new',
        'connections': {...managed, 'scanning': true},
      };
      await h.show(t, page: 'agents');
      pending.completeError(const ClientFailure('invalid_package'));
      await t.pumpAndSettle();
      expect(find.textContaining('安装包校验失败'), findsNothing);
      h.view = {
        ...status,
        'connections': {
          ...managed,
          'adapters': {'configured': true, 'rows': []},
        },
      };
      await h.show(t, page: 'adapters');
      expect(h.calls.last.$2, {'action': 'check-updates'});
      expect(find.text('当前没有可用的适配器。'), findsOneWidget);
    },
  );

  testWidgets(
    'onboarding can dismiss after failed or delayed later preference and while offline',
    (t) async {
      final h = Harness();
      h.view = {
        ...status,
        'connections': {'showOnboarding': true, 'installations': []},
      };
      final save = Completer<Json>();
      h.handler = (_, body) async =>
          body['action'] == 'later' ? save.future : <String, dynamic>{};
      await resize(t, width: 390, height: 540);
      await h.show(t, onboarding: true);
      expect(find.textContaining('未发现支持的安装'), findsOneWidget);
      final heading = t.getRect(find.text('连接本机 Agent'));
      final detail = t.getRect(find.textContaining('连接后可同步工作区'));
      expect(
        t.getCenter(find.byType(RovewireMark)).dy,
        closeTo((heading.top + detail.bottom) / 2, .1),
      );
      await click(t, '稍后配置');
      expect(h.calls.last.$2, {'action': 'later'});
      expect(find.text('仅本次关闭'), findsOneWidget);
      save.completeError(const ClientFailure('permission_denied'));
      await t.pumpAndSettle();
      expect(find.textContaining('未能保存偏好'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(h.closed, 1);
      h.online = false;
      await h.show(t, onboarding: true);
      await click(t, '仅本次关闭');
      expect(h.closed, 2);
      expect(h.calls, hasLength(2));
    },
  );

  testWidgets(
    'deferred sync is distinguished from confirmation and onboarding closes on a saved workspace',
    (t) async {
      final h = Harness();
      await resize(t);
      h.handler = (_, body) async {
        if (body['action'] == 'sync')
          throw const ClientFailure('wait_confirmation');
        return {};
      };
      await h.show(t, onboarding: true);
      await click(t, '同步工作区');
      expect(h.calls.last.$2, {'action': 'sync', 'id': 'installation-1'});
      expect(find.textContaining('当前任务结束后会自动同步'), findsOneWidget);
      expect(h.closed, 0);
      await click(t, '添加工作区');
      expect(h.closed, 1);
      expect(h.calls.last.$2, {'action': 'workspace'});
    },
  );

  testWidgets(
    'read-only hosts retain offline badges without discovery commands',
    (t) async {
      final h = Harness();
      h.view = {...status}..remove('connections');
      await resize(t);
      await h.show(t, page: 'agents');
      expect(find.byType(AgentBadge), findsOneWidget);
      expect(find.text('已连接'), findsOneWidget);
      h.online = false;
      await h.show(t, page: 'agents');
      expect(t.widget<AgentBadge>(find.byType(AgentBadge)).offline, isTrue);
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'explicit close during pending setup ignores the late successful response',
    (t) async {
      final h = Harness();
      h.view = {
        ...status,
        'connections': {'showOnboarding': true, 'installations': []},
      };
      final save = Completer<Json>();
      h.handler = (_, body) async =>
          body['action'] == 'later' ? save.future : <String, dynamic>{};
      await resize(t);
      await h.show(t, onboarding: true);
      await click(t, '稍后配置');
      await click(t, '仅本次关闭');
      expect(h.closed, 1);
      save.complete({});
      await t.pumpAndSettle();
      expect(h.closed, 1);
      expect(h.calls.map((e) => e.$2['action']), ['scan', 'later']);
    },
  );
}
