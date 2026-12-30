import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/appearance_data.dart';
import 'package:rovewire_ui/src/settings/connections_data.dart';
import 'package:rovewire_ui/src/settings/pairing_data.dart';
import 'package:rovewire_ui/src/settings/diagnostic_data.dart';
import 'package:rovewire_ui/src/settings/pages.dart';
import 'package:rovewire_ui/src/settings/settings_data.dart';
import 'package:rovewire_ui/src/settings/actions.dart';

void main() {
  test(
    'damaged local values fall back safely and zoom does not feed type size',
    () {
      final data = SettingsData.fromJson({}, {}, {
        'mode': 'broken',
        'appearance': {
          'size': 900,
          'dark': {'foreground': 'blue', 'accent': '#405060', 'extra': 1},
        },
        'zoom': double.nan,
        'closeBehavior': 'quit',
        'grouping': 'invalid',
      });
      expect(data.zoom, 1);
      expect(data.closeBehavior, 'ask');
      expect(data.theme.mode, 'system');
      expect(data.grouping, 'workspace');
      expect(data.theme.appearance['size'], 15);
      expect(data.theme.colors('dark'), {'accent': '#405060'});
      expect(SettingsData.fromJson({}, {}, {'zoom': 9}).zoom, 1.5);
      expect(SettingsData.fromJson({}, {}, {'zoom': .01}).zoom, .8);
    },
  );
  test(
    'theme round trip rejects unsupported fields, palette injection and oversized UTF-8',
    () {
      final theme = ThemeProfile.preferences({
        'mode': 'dark',
        'appearance': {
          'preset': 'tide',
          'font': 'serif',
          'dark': {'accent': '#Ff9900'},
          'light': {'background': '#012345'},
        },
      });
      expect(ThemeProfile.decode(theme.encode())!.snapshot, theme.snapshot);
      for (final bad in <Json>[
        {'version': 2},
        {'mode': 0},
        {'env': 'external'},
        {
          'appearance': {'preset': 'tide'},
        },
        for (final x in [
          {'reduced': 1},
          {'size': 19},
          {'font': 'test'},
          {'width': 799},
          {
            'light': {'accent': '#abc'},
          },
          {
            'dark': {'id': '#112233'},
          },
        ])
          {
            'appearance': {...theme.appearance, ...x},
          },
      ]) {
        expect(ThemeProfile.parse({...theme.snapshot, ...bad}), isNull);
      }
      expect(ThemeProfile.decode('[]'), isNull);
      expect(ThemeProfile.decode(' ' * 16384 + theme.encode()), isNull);
      final preset = theme.change('preset', 'paper');
      expect(preset['appearance']['dark'], isEmpty);
      expect(preset['appearance']['light'], isEmpty);
      expect(theme.colors('dark'), isNotEmpty);
    },
  );
  test(
    'agent selection cannot silently retarget a pending lifecycle operation',
    () {
      final row = {
        'agent': 'pi',
        'id': 'selected',
        'selected': true,
        'enabled': true,
      };
      ConnectionData snapshot(
        List<Json> list, {
        String rollback = '1',
        bool scanning = false,
      }) => ConnectionData({
        'scanning': scanning,
        'installations': list,
        'adapters': {
          'rows': [
            {'id': 'pi', 'current': '2', 'rollback': rollback},
          ],
        },
      });
      final target = snapshot([row]).target('rollback', 'pi');
      expect(target, isNotNull);
      expect(snapshot([row], rollback: '2').target('rollback', 'pi'), isNull);
      expect(
        snapshot([row], rollback: '3').target('rollback', 'pi'),
        isNot(target),
      );
      expect(snapshot([row], scanning: true).target('rollback', 'pi'), isNull);
      expect(
        snapshot([
          row,
          {...row, 'id': 'another'},
        ]).target('disable', 'pi'),
        isNull,
      );
      expect(
        snapshot([
          {...row, 'enabled': null},
        ]).target('remove-adapter', 'pi'),
        isNull,
      );
      expect(
        snapshot([
          {...row, 'enabled': false, 'missing': true},
        ]).target('enable', 'pi'),
        isNull,
      );
    },
  );
  test(
    'search respects live capabilities, system display labels and full width Latin input',
    () {
      List<SettingsHit> query(Json status, String text) => searchPages(
        pagesFor(
          SettingsData.fromJson(status, {}, {}, localAgents: localAgents),
          apple: false,
          desktop: false,
          canExit: false,
          pairing: true,
        ),
        text,
      );
      expect(
        query({'environment': '本机 · win32'}, '设备 Ｗｉｎｄｏｗｓ').single.item!.id,
        'diagnostics',
      );
      expect(query({'environment': '本机 · darwin'}, 'Windows'), isEmpty);
      expect(query({}, '配对码'), isEmpty);
      expect(query({}, '关闭窗口时'), isEmpty);
      expect(query({}, '适配器更新'), isEmpty);
      final managed = {
        'connections': {
          'installations': [
            {'id': 'one', 'agent': 'pi', 'selected': true, 'enabled': true},
          ],
        },
      };
      expect(query(managed, '停用').single.page.id, 'agents');
      expect(query(managed, '启用'), isEmpty);
      expect(query({}, '字体').first.item!.id, 'font');
    },
  );
  test(
    'temporary discovery excludes local and duplicate devices, malformed QR is rejected',
    () {
      PairingReply reply(Object qr) => PairingReply({
        'local': {'id': 'me'},
        'discovered': [
          {'id': 'me'},
          {'id': 'x', 'name': 'first'},
          {'id': 'x', 'name': 'duplicate'},
          {},
        ],
        'invite': {'qr': qr},
      });
      expect(reply([]).discovered.single.name, 'first');
      expect(reply(['010', '101', '010']).qr, hasLength(3));
      for (final bad in [
        [],
        ['1', '01'],
        ['10', 'x1'],
        [null],
        List.filled(178, '0' * 178),
      ]) {
        expect(reply(bad).qr, isEmpty);
      }
      final raw = compactCode('AaB9- zY03 -AbcD 23zZ');
      expect(validCode(raw), isTrue);
      expect(groupedCode(raw), 'AaB9-zY03-AbcD-23zZ');
      expect(validCode(raw + '9'), isFalse);
      expect(validCode('é' + raw.substring(1)), isFalse);
    },
  );
  test(
    'diagnostic projection honors explicit empty agents and replacement peer identity',
    () {
      final catalog = {
        'hosts': {
          'pi': {'state': 'ready'},
        },
      };
      expect(SettingsData.fromJson({'agents': {}}, catalog, {}).hosts, isEmpty);
      final status = {
        'agents': {
          'lan-1234567890abcdef-pi': {'connected': true, 'deviceId': 'old'},
        },
        'lan': {
          'peer': {'id': 'new', 'role': 'controller', 'state': 'connected'},
        },
      };
      expect(
        SettingsData.fromJson(status, catalog, {}).hosts.single.connected,
        isFalse,
      );
      final s = DiagnosticSession({
        'features': ['model.select'],
        'capabilities': {
          'operations': {
            'model.select': {'enabled': false},
          },
        },
        'rows': [
          for (var i = 0; i < 40; i++)
            {'kind': 'gap', 'cursor': i, 'code': 'lost'},
        ],
        'telemetry': {
          'recent': [
            {'firstDeltaAt': 1, 'submitAt': 2},
          ],
        },
      });
      expect(s.gaps.length, 20);
      expect(s.gapCount, 40);
      expect(s.gaps.first.$2, '39');
      expect(s.timing.first[2], '—');
      expect(s.fields['Capabilities'], contains('modelSelect=false'));
    },
  );
  test('errors never echo arbitrary service text', () async {
    expect(problem('unsafe secret'), isNot(contains('secret')));
    await expectLater(
      invoke(
        (_, _) async => {'error': 'invalid_code', 'message': 'unsafe secret'},
        'pairing',
        {},
      ),
      throwsA(
        predicate<Object>(
          (e) =>
              errorCode(e) == 'invalid_code' && !problem(e).contains('unsafe'),
        ),
      ),
    );
  });
}
