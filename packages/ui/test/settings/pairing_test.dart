import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/controls.dart';
import 'package:rovewire_ui/src/settings/pages.dart';
import 'package:rovewire_ui/src/settings/pairing.dart';
import 'package:rovewire_ui/src/settings/pairing_controls.dart';
import 'support.dart';

const device = {'id': 'other', 'name': '测试电脑', 'platform': 'linux'};
const peer = {
  ...device,
  'role': 'host',
  'state': 'connected',
  'revision': 'r1',
  'workspaces': [share],
};
const share = {'id': 's1', 'name': '计划'};
const other = {'id': 's2', 'name': '图层'};
const code = 'aB12eF34Gh56iJ78';

Json viewWith(Json p) => {
  ...status,
  'lan': {'local': local, 'peer': p},
};
Json reply({Json? pending, String value = code, int? expires}) => {
  'local': local,
  'invite': {
    'code': value,
    'qr': ['101', '010', '110'],
    'expiresAt': expires ?? DateTime.now().millisecondsSinceEpoch + 180000,
  },
  if (pending != null) 'pending': pending,
  'workspaces': [share, other],
};
Future<void> close(WidgetTester t) async {
  await t.pumpWidget(const SizedBox());
  await t.pumpAndSettle();
}

void main() {
  testWidgets(
    'invitation is actionable only while visible and reopening uses a fresh flow',
    (t) async {
      final h = Harness();
      h.handler = (_, body) async =>
          body['action'] == 'cancel' ? {'local': local} : reply();
      await resize(t);
      await h.show(t, page: 'pairing');
      expect(h.calls, isEmpty);
      await click(t, '显示配对信息');
      final first = h.calls.single.$2['flow'] as int;
      expect(h.calls.single.$1, 'pairing');
      expect(find.bySemanticsLabel('本机配对二维码'), findsOneWidget);
      expect(find.text('aB12-eF34-Gh56-iJ78'), findsOneWidget);
      h.visible = false;
      await h.show(t, page: 'pairing');
      expect(find.text('aB12-eF34-Gh56-iJ78'), findsNothing);
      expect(h.calls.last.$2, {'action': 'cancel', 'flow': first});
      h.visible = true;
      await h.show(t, page: 'pairing');
      await click(t, '显示配对信息');
      final second = h.calls.last.$2['flow'] as int;
      expect(second, greaterThan(first));
      await click(t, '常规');
      expect(h.calls.last.$2, {'action': 'cancel', 'flow': second});
      final count = h.calls.length;
      await t.pump(const Duration(seconds: 3));
      expect(h.calls.length, count);
      await close(t);
    },
  );

  testWidgets(
    'expiry hides both representations immediately while a fresh service inspection is pending',
    (t) async {
      final h = Harness()..reduce = true;
      final refresh = Completer<Json>();
      final clock = t.binding.clock;
      final start = clock.now().millisecondsSinceEpoch;
      h.handler = (_, body) async => switch (body['action']) {
        'invite' => reply(expires: start + 180000),
        'inspect' => refresh.future,
        _ => {'local': local},
      };
      final data = h.data;
      final page = pagesFor(
        data,
        desktop: false,
        canExit: false,
        apple: false,
        manage: true,
        pairing: true,
      ).firstWhere((p) => p.id == 'pairing');
      await resize(t, width: 390, height: 844);
      await t.pumpWidget(
        h.wrap(
          SingleChildScrollView(
            child: PairingPane(
              data: data,
              page: page,
              onAction: h.action,
              anchor: (_, child) => child,
              now: clock.now,
            ),
          ),
        ),
      );
      await click(t, '显示配对信息');
      expect(find.text('aB12-eF34-Gh56-iJ78'), findsOneWidget);
      await t.pump(const Duration(seconds: 180));
      expect(find.text('aB12-eF34-Gh56-iJ78'), findsNothing);
      expect(find.bySemanticsLabel('本机配对二维码'), findsNothing);
      expect(h.calls.where((c) => c.$2['action'] == 'inspect'), hasLength(1));
      refresh.complete(
        reply(expires: start + 360000, value: 'ABcd23tY5Ght00Aa'),
      );
      await t.pumpAndSettle();
      expect(find.text('ABcd-23tY-5Ght-00Aa'), findsOneWidget);
      await close(t);
    },
  );

  testWidgets(
    'invalid QR, mismatched identity and late invitation never expose credentials',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'pairing');
      h.handler = (_, body) async => {
        ...reply(),
        'invite': {
          'code': code,
          'qr': ['10', '1'],
          'expiresAt': DateTime.now().millisecondsSinceEpoch + 180000,
        },
      };
      await click(t, '显示配对信息');
      expect(find.text('一次性配对码'), findsNothing);
      expect(find.textContaining('已关闭'), findsOneWidget);
      h.handler = (_, body) async => {...reply(), 'local': device};
      await click(t, '显示配对信息');
      expect(find.textContaining('核实设备身份'), findsOneWidget);
      final late = Completer<Json>();
      h.handler = (_, body) async =>
          body['action'] == 'invite' ? late.future : {'local': local};
      await click(t, '显示配对信息');
      await click(t, '隐藏配对信息');
      late.complete(reply());
      await t.pumpAndSettle();
      expect(find.text('一次性配对码'), findsNothing);
      expect(h.calls.last.$2['action'], 'cancel');
      await close(t);
    },
  );

  testWidgets(
    'discovery excludes current device and duplicate rows and joins the selected ID with exact case',
    (t) async {
      final h = Harness();
      h.handler = (_, body) async => switch (body['action']) {
        'discover' || 'inspect' => {
          'local': local,
          'discovered': [
            local,
            device,
            device,
            {...device, 'name': '另一个', 'id': 'other2'},
          ],
        },
        'join' => {'local': local, 'joining': device},
        _ => {'local': local},
      };
      await resize(t, width: 390, height: 844);
      await h.show(t, page: 'pairing');
      await click(t, '连接其他电脑');
      expect(find.text('连接'), findsNWidgets(2));
      await t.tap(find.text('连接').first);
      await t.pumpAndSettle();
      expect(find.text('输入配对码'), findsOneWidget);
      final field = find.descendant(
        of: find.byType(CodePrompt),
        matching: find.byType(TextField),
      );
      expect(t.widget<TextField>(field).autofillHints, isNull);
      expect(
        t
            .widget<EditableText>(
              find.descendant(of: field, matching: find.byType(EditableText)),
            )
            .autofillHints,
        isNull,
      );
      await t.enterText(field, '###');
      await t.pumpAndSettle();
      await click(t, '发送配对请求');
      expect(h.calls.where((e) => e.$2['action'] == 'join'), isEmpty);
      await t.enterText(field, 'aB12 eF34-Gh56iJ78');
      await t.pumpAndSettle();
      expect(
        t.widget<TextField>(field).controller!.text,
        'aB12-eF34-Gh56-iJ78',
      );
      await click(t, '发送配对请求');
      expect(h.calls.where((e) => e.$2['action'] == 'join').single.$2, {
        'action': 'join',
        'id': 'other',
        'code': code,
        'flow': h.calls.first.$2['flow'],
      });
      expect(find.textContaining('正在等待 测试电脑 确认'), findsOneWidget);
      await click(t, '取消连接');
      expect(find.byType(CodePrompt), findsNothing);
      await close(t);
    },
  );

  testWidgets(
    'loss of discovery dismisses an open prompt and a stale result cannot restart it',
    (t) async {
      final h = Harness();
      var present = true;
      h.handler = (_, body) async => {
        'local': local,
        'discovered': present ? [device] : [],
      };
      await resize(t);
      await h.show(t, page: 'pairing');
      await click(t, '连接其他电脑');
      await click(t, '连接');
      expect(find.byType(CodePrompt), findsOneWidget);
      present = false;
      await t.pump(const Duration(seconds: 1));
      await t.pumpAndSettle();
      expect(find.byType(CodePrompt), findsNothing);
      expect(find.textContaining('无法连接这台电脑'), findsOneWidget);
      expect(h.calls.any((e) => e.$2['action'] == 'join'), isFalse);
      await close(t);
    },
  );

  testWidgets(
    'explicit approval binds the current request, exact chosen grants and flow',
    (t) async {
      final h = Harness();
      final pending = {...device, 'approvalId': 'approve'};
      final initial = reply(pending: pending);
      h.handler = (_, body) async =>
          body['action'] == 'accept' ? {'local': local, 'peer': peer} : initial;
      await resize(t);
      await h.show(t, page: 'pairing');
      await click(t, '显示配对信息');
      expect(find.text('一次性配对码'), findsNothing);
      expect(find.textContaining('未选择工作区'), findsOneWidget);
      await click(t, '图层');
      await click(t, '确认配对');
      expect(h.calls.last.$2, {
        'action': 'accept',
        'approvalId': 'approve',
        'id': 'other',
        'workspaces': ['s2'],
        'flow': h.calls.first.$2['flow'],
      });
      expect(find.textContaining('正在同步连接状态'), findsOneWidget);
      expect(find.byType(Tick), findsNothing);
      h.view = viewWith(peer);
      await h.show(t, page: 'pairing');
      expect(find.text('断开'), findsOneWidget);
      expect(h.calls, hasLength(2));
    },
  );

  testWidgets('a new approval resets selection, refusing it sends no grants', (
    t,
  ) async {
    final h = Harness()..reduce = true;
    final expires = DateTime.now().millisecondsSinceEpoch + 180000;
    h.handler = (_, body) async => reply(
      pending: {
        ...device,
        'approvalId': body['action'] == 'invite' ? 'a' : 'b',
      },
      expires: expires,
    );
    await resize(t);
    await h.show(t, page: 'pairing');
    await click(t, '显示配对信息');
    await click(t, '计划');
    expect(find.textContaining('未选择工作区'), findsNothing);
    await t.pump(const Duration(seconds: 1));
    await t.pumpAndSettle();
    expect(find.textContaining('未选择工作区'), findsOneWidget);
    await click(t, '拒绝');
    expect(h.calls.last.$2, {
      'action': 'deny',
      'id': 'other',
      'approvalId': 'b',
      'flow': h.calls.first.$2['flow'],
    });
    await close(t);
  });

  testWidgets('only host can edit grants, including revoking the final share', (
    t,
  ) async {
    final h = Harness()..view = viewWith(peer);
    h.handler = (_, body) async => {
      'local': local,
      'peer': peer,
      'workspaces': [share, other],
    };
    await resize(t);
    await h.show(t, page: 'pairing');
    await click(t, '调整授权');
    await click(t, '保存授权');
    expect(h.calls.single.$2, {'action': 'inspect'});
    await click(t, '计划');
    await click(t, '保存授权');
    expect(h.calls.last.$2, {
      'action': 'grants',
      'revision': 'r1',
      'workspaces': [],
    });
    h.view = viewWith({...peer, 'role': 'controller'});
    await h.show(t, page: 'pairing');
    expect(find.text('调整授权'), findsNothing);
    await click(t, '断开');
    expect(h.calls.last.$2, {'action': 'disconnect', 'revision': 'r1'});
  });

  testWidgets(
    'revision replacement retires approval, grant and unpair state, retries remain service-driven',
    (t) async {
      final h = Harness()..view = viewWith(peer);
      final inspect = Completer<Json>();
      h.handler = (_, body) async =>
          body['action'] == 'inspect' ? inspect.future : {'local': local};
      await resize(t);
      await h.show(t, page: 'pairing');
      await click(t, '调整授权');
      h.view = viewWith({...peer, 'revision': 'r2'});
      await h.show(t, page: 'pairing');
      inspect.complete({
        'local': local,
        'peer': peer,
        'workspaces': [share, other],
      });
      await t.pumpAndSettle();
      expect(find.text('保存授权'), findsNothing);
      await click(t, '解除配对');
      expect(find.text('确认解除配对'), findsOneWidget);
      h.view = viewWith({
        ...peer,
        'revision': 'r3',
        'state': 'exhausted',
        'listening': false,
      });
      await h.show(t, page: 'pairing');
      expect(find.text('确认解除配对'), findsNothing);
      expect(find.textContaining('正在恢复本机监听'), findsOneWidget);
      await t.pump(const Duration(seconds: 16));
      expect(h.calls, hasLength(1));
      await click(t, '重试');
      expect(h.calls.last.$2, {'action': 'retry', 'revision': 'r3'});
      await click(t, '解除配对');
      await click(t, '确认解除配对');
      expect(h.calls.last.$2, {'action': 'unpair', 'revision': 'r3'});
    },
  );

  testWidgets(
    'hiding the app clears the live invitation and resume cannot restart discovery',
    (t) async {
      final h = Harness();
      h.handler = (_, body) async =>
          body['action'] == 'invite' ? reply() : {'local': local};
      await resize(t, width: 390, height: 844);
      await h.show(t, page: 'pairing');
      await click(t, '显示配对信息');
      final flow = h.calls.single.$2['flow'];
      expect(find.bySemanticsLabel('本机配对二维码'), findsOneWidget);
      for (final state in [
        AppLifecycleState.inactive,
        AppLifecycleState.hidden,
        AppLifecycleState.paused,
        AppLifecycleState.hidden,
        AppLifecycleState.inactive,
        AppLifecycleState.resumed,
      ]) {
        t.binding.handleAppLifecycleStateChanged(state);
      }
      await t.pumpAndSettle();
      expect(find.bySemanticsLabel('本机配对二维码'), findsNothing);
      expect(h.calls.last.$2, {'action': 'cancel', 'flow': flow});
      await t.pump(const Duration(seconds: 2));
      expect(h.calls, hasLength(2));
      await close(t);
    },
  );
}
