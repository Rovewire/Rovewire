import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/catalog/catalog_data.dart';
import 'package:rovewire_ui/src/core/drafts.dart';
import 'package:rovewire_ui/src/core/identity.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/core/storage.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/network_controls.dart';
import 'package:rovewire_ui/src/settings/pairing_data.dart';
import '../support/hub.dart';
import 'support.dart';

void main() {
  testWidgets(
    'merged drafts require a fresh grant and keep both original texts',
    (t) async {
      const host = 'lan-abcdefghijklmnop-pi';
      const ref = 'lan-abcdefghijklmnop-provider';
      final row = <String, dynamic>{
        'host': host,
        'hostRef': ref,
        'shareId': 'project',
        'workspaceId': 'w',
        'agentId': 'pi',
        'deviceId': 'peer',
        'nativeHandle': 'session',
      };
      final peer = <String, dynamic>{
        'id': 'peer',
        'canControl': true,
        'state': 'disconnected',
        'remoteWorkspaces': [
          {'id': 'project'},
        ],
      };
      final agent = <String, dynamic>{
        ...row,
        'connected': false,
        'offline': true,
        'shares': [row],
      };
      final status = <String, dynamic>{
        'ready': true,
        'lan': {
          'peers': [peer],
        },
        'agents': {host: agent},
      };
      final target = SessionTarget(row);
      const snapshot = {
        'draftSources': [
          {'prefix': 'lan-1111111111111111-', 'label': '家庭'},
          {'prefix': 'lan-2222222222222222-', 'label': '工作'},
          {'prefix': 'other', 'label': '不匹配'},
        ],
      };
      final preview = CatalogData.fromJson(status, {
        'sessions': [
          {
            ...row,
            'dial': true,
            'mark': 'handle',
            'offline': true,
            'running': true,
          },
        ],
      });
      expect(preview.sessions.single.enabled, isTrue);
      expect(preview.sessions.single.status, contains('点击连接'));
      expect(target.mergedDrafts(status, snapshot), isEmpty);
      peer['state'] = 'connected';
      agent
        ..['connected'] = true
        ..['offline'] = false;
      final sources = target.mergedDrafts(status, snapshot);
      expect(sources.values, orderedEquals(['家庭', '工作']));
      final records = LocalRecords(MemoryStore());
      final editors = EditorRecords(records);
      for (final source in sources.entries) {
        editors.edit(await editors.open(source.key), source.value + '草稿', 0);
      }
      await editors.flush();
      editors.dispose();
      final restored = EditorRecords(records);
      final scope = target.localKey(status);
      final draft = await restored.openWithSources(scope, sources);
      expect(draft.text, isEmpty);
      expect(draft.inherited, {'家庭': '家庭草稿', '工作': '工作草稿'});
      restored.edit(draft, '当前草稿', 0);
      expect((await restored.open(sources.keys.first)).text, '家庭草稿');
      peer['canControl'] = false;
      expect(
        (await restored.openWithSources(
          scope,
          target.mergedDrafts(status, snapshot),
        )).inherited,
        isEmpty,
      );
      await restored.flush();
      restored.dispose();
    },
  );
  test('network appearance survives switching, merging and restart', () async {
    final records = LocalRecords(MemoryStore());
    final prefs = ClientPreferences(records);
    await prefs.update({'mode': 'dark'});
    prefs.activate('home', origins: ['home']);
    expect(prefs.mode, 'dark');
    prefs.activate('work', origins: ['work']);
    expect(prefs.mode, 'system');
    await prefs.update({'mode': 'light'});
    prefs.activate('home', origins: ['home']);
    expect(prefs.mode, 'dark');
    prefs.activate('combined', origins: ['home', 'work']);
    expect(prefs.mode, 'dark');
    await prefs.update({'zoom': 1.25});
    final restored = ClientPreferences(records);
    await restored.load();
    expect(restored.mode, 'dark');
    expect(restored.zoom, 1.25);
    restored.activate('office', origins: ['office']);
    expect(restored.mode, 'system');
    restored.activate('combined', origins: ['home', 'work']);
    expect(restored.zoom, 1.25);
  });

  test('same named devices only expose their own grants and online state', () {
    final lan = {
      'peers': [
        {'id': 'a', 'name': 'PC', 'canControl': false, 'role': 'controller'},
        {
          'id': 'b',
          'name': 'PC',
          'canControl': true,
          'role': 'host',
          'remoteWorkspaces': [grant],
        },
        {
          'id': 'c',
          'name': 'PC',
          'canControl': true,
          'state': 'disconnected',
          'available': true,
        },
      ],
    };
    expect(remotePeer(lan, 'a'), isEmpty);
    expect(remotePeer(lan, 'b')['workspaces'], [grant]);
    expect(PairedDevice(remotePeer(lan, 'c')).status(0), '在线，可直连');
  });

  for (final canHost in [true, false]) {
    testWidgets('new permissions share nothing by default, canHost=$canHost', (
      t,
    ) async {
      await resize(t, width: 390, height: 844);
      final h = Harness()..reduce = true;
      Json? submitted;
      await t.pumpWidget(
        h.wrap(
          SingleChildScrollView(
            child: PermissionEditor(
              initial: const {},
              choices: const [],
              canHost: canHost,
              label: '保存授权',
              onSave: (value, merge) {
                submitted = value;
                expect(merge, isFalse);
              },
            ),
          ),
        ),
      );
      await click(t, '保存授权');
      expect(submitted, {
        'serve': canHost,
        'control': true,
        'mode': 'none',
        'workspaces': [],
      });
      if (canHost) {
        await click(t, '全部共享');
        expect(find.textContaining('以后在本机新增'), findsOneWidget);
        await click(t, '保存授权');
        expect(submitted!['mode'], 'all');
        expect(submitted!.containsKey('register'), isFalse);
      } else {
        expect(find.text('允许本设备被控'), findsNothing);
        expect(find.text('全部共享'), findsNothing);
      }
    });
  }
}
