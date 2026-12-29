import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/workspace/data.dart';
import 'package:rovewire_ui/src/workspace/files.dart';
import 'package:rovewire_ui/src/workspace/tree_model.dart';
import 'fixture.dart';

void main() {
  test(
    'a file candidate or readable catalog row alone never grants browsing',
    () {
      final original = WorkspaceData.fromSnapshot(
        hub.snapshots['binding-a']!,
        objects(hub.catalog['workspaces']).single,
      );
      expect(original.canRead, isTrue);
      expect(original.canBrowse, isFalse);
      final data = projection(extra: {'mode': 'read'});
      expect(data.canBrowse, isTrue);
      expect(data.request({'action': 'list', 'path': '', 'hostRef': 'wrong'}), {
        'action': 'list',
        'path': '',
        'sessionId': 'session-a',
        'hostRef': 'host-local',
        'workspaceId': 'workspace-a',
      });
      expect(projection(workspace: {'canRead': false}).canBrowse, isFalse);
      expect(
        projection(
          status: {
            ...hub.status,
            'connections': {
              'directories': [
                {'id': 'workspace-a', 'path': 'new'},
              ],
            },
          },
        ).canBrowse,
        isFalse,
      );
    },
  );
  test(
    'binding, status, identity and mount changes retire data even if the key is reused',
    () {
      final data = projection(rows: [event('1')]);
      for (final invalid in [
        projection(extra: {'bindingId': 'another'}),
        projection(extra: {'sessionId': ''}),
        projection(extra: {'mode': 'start'}),
        projection(extra: {'hostRef': 'foreign'}),
        projection(extra: {'offline': true}),
        projection(extra: {'restricted': true}),
        projection(workspace: {'availability': 'restricted'}),
        projection(online: false),
        projection(workspace: {'workspaceId': 'elsewhere'}),
        projection(workspace: {'shareId': 'x'}),
        projection(
          status: {
            ...hub.status,
            'gateway': {'state': 'error'},
          },
        ),
        projection(status: {...hub.status, 'agents': {}}),
        projection(workspace: {'canRead': false}, rows: [event('2')]),
      ]) {
        expect(invalid.canRead, isFalse);
        expect(invalid.label, '工作区');
        expect(invalid.groups, isEmpty);
        expect(invalid.changes, isEmpty);
        expect(invalid.scope, isNot(data.scope));
      }
      expect(projection(extra: {'generation': 33}).scope, data.scope);
      expect(projection(extra: {'epoch': '2'}).scope, isNot(data.scope));
      expect(
        projection(status: {...hub.status, 'instance': 'new'}).scope,
        isNot(data.scope),
      );
    },
  );
  test('paired directory requires current device, agent and peer share', () {
    final remote = {
      'deviceId': 'peer',
      'agentId': 'cli',
      'shareId': 'allowed',
      'host': 'lan-pi',
    };
    final status = {
      ...hub.status,
      'agents': {
        'lan-pi': {
          ...remote,
          'hostRef': 'host-local',
          'connected': true,
          'shares': [
            {'workspaceId': 'workspace-a', 'shareId': 'allowed'},
          ],
        },
      },
      'lan': {
        'peer': {
          'role': 'controller',
          'id': 'peer',
          'state': 'connected',
          'workspaces': [
            {'id': 'allowed'},
          ],
        },
      },
    };
    expect(
      WorkspaceData.fromSnapshot(
        snapshot(extra: remote),
        mount(extra: remote),
      ).canBrowse,
      isFalse,
    );
    expect(
      projection(extra: remote, workspace: remote, status: status).canBrowse,
      isTrue,
    );
    expect(
      projection(
        extra: remote,
        workspace: remote,
        status: {...status, 'lan': {}},
      ).canRead,
      isFalse,
    );
  });
  test(
    'changes are newest first, deduplicated, restricted and denied operations stay hidden',
    () {
      final rows = [
        event('2'),
        event('3'),
        event('2'),
        {...event('3'), 'restricted': true},
        event('4'),
      ];
      expect(projection(rows: rows).changes.map((c) => c.seq), ['4', '2']);
      expect(
        projection(
          rows: rows,
          operations: {
            'changes.summary': {'enabled': false},
          },
        ).changes,
        isEmpty,
      );
      expect(
        projection(
          rows: rows,
          operations: {
            'changes.diff': {'enabled': false},
          },
        ).canDiff,
        isFalse,
      );
      expect(
        () => checkedChange(
          result({
            'files': [
              {'restricted': true},
            ],
          }),
          '2',
        ),
        throwsA(isA<ClientFailure>()),
      );
    },
  );
  test(
    'only advertised and bound tasks are shown, with no inferred tool metadata',
    () {
      final tasks = {
        'key': 'binding-a',
        'agents': [
          {'label': 'search', 'state': 'resident'},
        ],
        'jobs': [
          {'kind': 'old', 'state': 'killed'},
          {'kind': 'lint', 'state': 'failed', 'progress': '2/4'},
        ],
      };
      final ops = {
        'agent.list': {'enabled': true},
        'job.list': {'enabled': true},
      };
      final data = projection(tasks: tasks, operations: ops);
      expect(data.groups.map((g) => g.label), ['子代理', '后台任务']);
      expect(data.groups.last.entries.first.detail, '2/4');
      expect(data.groups.last.compactCount, 1);
      expect(projection(tasks: tasks).groups.single.label, '当前会话');
      expect(
        projection(
          tasks: {...tasks, 'key': 'other'},
          operations: ops,
        ).groups.single.label,
        '当前会话',
      );
      expect(
        projection(
          extra: {
            'plan': {
              'items': [
                {'text': 'task', 'state': 'invalid'},
              ],
            },
          },
        ).groups.single.label,
        '当前会话',
      );
    },
  );
  test(
    'only visible history can expose reference and attachment display metadata',
    () {
      final rows = <Json>[
        {
          'kind': 'assistant',
          'cursor': '1',
          'text': '[rovewire-ref:src/main.dart:14]',
          'media': [
            {'resourceId': 'rid', 'type': 'file', 'availability': 'available'},
            {
              'resourceId': 'blocked',
              'availability': 'restricted',
              'type': 'image',
              'name': 'hidden',
            },
          ],
        },
        {'kind': 'tool', 'text': '[rovewire-ref:tool.md]'},
        {
          'kind': 'user',
          'text': '[rovewire-ref:hidden.md]',
          'restricted': true,
        },
      ];
      final data = projection(
        rows: rows,
        inbox: [
          {
            'resource_id': 'rid',
            'kind': 'file',
            'filename': 'dir/audio.wav',
            'bytes': 6,
          },
        ],
        operations: {
          'resource.read': {'enabled': true},
        },
      );
      expect(data.groups[1].entries.single.name, 'audio.wav');
      expect(data.groups[1].entries.single.media?['resourceId'], 'rid');
      expect(projection(rows: rows).groups[1].entries.single.media, isNull);
      expect(data.groups.last.entries.single.name, 'main.dart');
      expect(data.groups.last.entries.single.meta, '14');
    },
  );
  test(
    'relative path, query and direct-child restrictions use service limits',
    () {
      for (final bad in [
        '',
        '/a',
        r'a\b',
        'C:/a',
        '../x',
        'a/..',
        'foo//a',
        'aux.txt',
        'a.',
        'x\u0000',
        'a\u202e.txt',
        '字' * 256,
        List.filled(129, 'd').join('/'),
      ]) {
        expect(validFilePath(bad), isFalse, reason: bad);
      }
      for (final bad in ['a/../b', 'C:/dir', '/root', '*', '\n', 'a' * 257]) {
        expect(queryError(bad), isNotNull);
      }
      expect(validFilePath('src/测试 2.md'), isTrue);
      expect(validFilePath(List.filled(38, '层').join('/')), isTrue);
      expect(validFilePath(List.filled(5, '字' * 230).join('/')), isTrue);
      final page = DirectoryPage.decode({
        'entries': [
          file('a/ok'),
          dir('b'),
          file('a/../b'),
          file('a/b/c'),
          {...file('a/no'), 'availability': 'restricted'},
          {...file('a/hidden'), 'unavailable': true},
        ],
      }, parent: 'a');
      expect(page.entries.single.path, 'a/ok');
      expect(page.partial, isTrue);
      expect(
        () => DirectoryPage.decode({
          'entries': List.filled(101, file('foo')),
        }, parent: ''),
        throwsA(isA<ClientFailure>()),
      );
    },
  );
  test(
    'bounded text, markdown, SVG, binary, oversize and malformed image previews',
    () {
      FilePreview preview(Json r) =>
          FilePreview.decode('note.md', {'path': 'note.md', ...r});
      expect(preview(source('note.md', 'a\r\nb')).content, 'a\nb');
      expect(
        preview(source('note.md', markdown)).format,
        PreviewFormat.markdown,
      );
      expect(
        preview(source('note.md', 'a\n' * 1200)).format,
        PreviewFormat.source,
      );
      expect(
        preview(source('note.md', 'x' * 49153)).format,
        PreviewFormat.source,
      );
      expect(
        preview({
          ...source('note.md', '# hello'),
          'truncated': true,
          'size': 500000,
        }).format,
        PreviewFormat.source,
      );
      expect(
        FilePreview.decode('x.svg', source('x.svg', '<svg/>')).format,
        PreviewFormat.source,
      );
      expect(
        preview({'kind': 'binary', 'size': 42, 'content': 'ignore'}).content,
        isEmpty,
      );
      expect(
        preview({'kind': 'large', 'size': 2100000}).format,
        PreviewFormat.large,
      );
      for (final raw in [
        source('other', 'a'),
        {...source('note.md', '字'), 'size': 2},
        {...source('note.md', 'a'), 'unavailable': true},
        source('note.md', '\x00'),
        source('note.md', '字' * 45000),
        {'kind': 'text', 'size': -1, 'content': ''},
        {'kind': 'image', 'size': 10, 'mime': 'image/gif', 'content': 'AAAA'},
        {
          'kind': 'image',
          'size': 12,
          'mime': 'image/png',
          'content': base64Encode(List.filled(12, 0)),
        },
        {...source('note.md', 'ignore'), 'restricted': true},
      ]) {
        expect(() => preview(raw), throwsA(isA<ClientFailure>()));
      }
      const png =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      expect(
        preview({
          'size': base64Decode(png).length,
          'mime': 'image/png',
          'kind': 'image',
          'content': png,
        }).image,
        base64Decode(png),
      );
    },
  );
  test(
    'page retry keeps opaque cursors and repeated tokens stop traversal',
    () async {
      final requests = <Json>[];
      final tree = TreeModel(
        (body) async {
          requests.add(body);
          if (requests.length == 2) throw const ClientFailure('timeout');
          return {
            'entries': [file('one'), if (requests.length > 2) file('two')],
            'next': '100.abc',
          };
        },
        () {},
        (_) {},
      );
      await tree.load();
      await tree.activate(tree.lines.last);
      expect(tree.lines.last.hint, TreeHint.retry);
      await tree.activate(tree.lines.last);
      expect(requests.last, {
        'action': 'list',
        'path': '',
        'cursor': '100.abc',
      });
      expect(tree.lines.length, 3);
      expect(tree.lines.last.hint, TreeHint.partial);
    },
  );
  test(
    'stale cursor restarts once at the same directory and replaces changed children',
    () async {
      var n = 0;
      final tree = TreeModel(
        (body) async {
          if (body['path'] == '')
            return {
              'entries': [dir('src')],
            };
          expect(body['path'], 'src');
          if (++n == 2) throw const ClientFailure('stale_cursor');
          expect(body.containsKey('cursor'), isFalse);
          if (n == 1)
            return {
              'entries': [file('src/old')],
              'next': '20.a',
            };
          return {
            'entries': [file('src/new')],
          };
        },
        () {},
        (_) {},
      );
      await tree.load();
      await tree.activate(tree.lines.first);
      await tree.activate(tree.lines.last);
      expect(tree.lines.last.entry?.path, 'src/new');
      expect(n, 3);
    },
  );
  test(
    'late searches, nested duplicates and refresh cannot reintroduce removed paths',
    () async {
      final delayed = Completer<Json>();
      var roots = 0;
      final tree = TreeModel(
        (body) async {
          if (body['query'] == 'old') return delayed.future;
          if (body['query'] == 'src')
            return {
              'entries': [dir('src'), file('src/main')],
            };
          if (body['path'] == 'src')
            return {
              'entries': [file('src/main')],
            };
          return {
            'entries': [if (++roots == 1) dir('src')],
          };
        },
        () {},
        (e) => fail('unexpected $e'),
      );
      await tree.load();
      await tree.activate(tree.lines.first);
      tree.filter('old');
      final request = tree.load();
      tree.filter('src');
      await tree.load();
      await tree.activate(tree.lines.first);
      delayed.complete({
        'entries': [file('old')],
      });
      await request;
      expect(tree.lines.map((r) => r.entry?.path), ['src', 'src/main']);
      tree.filter('');
      expect(tree.lines.last.depth, 1);
      await tree.refresh();
      expect(tree.lines.single.hint, TreeHint.empty);
      tree.dispose();
    },
  );

  test('encoded reference ranges are decoded once and traversal is ignored', () {
    final data = projection(
      rows: [
        {
          'kind': 'user',
          'cursor': 'k',
          'text':
              '[rovewire-ref:src%2Fapp.dart#L12-L25] [rovewire-ref:%2E%2E%2Foutside] '
              '[rovewire-ref:src/app.dart:32] [rovewire-ref:%2Fabsolute]',
        },
      ],
    );
    final entry = data.groups.last.entries.single;
    expect(entry.name, 'app.dart');
    expect(entry.detail, 'src/app.dart');
    expect(entry.meta, '12-25');
    expect(entry.location?.cursor, 'k');
  });

  test('hidden root and unverified summaries cannot restore access', () {
    expect(
      () => DirectoryPage.decode({
        'availability': 'restricted',
        'entries': [file('stale')],
      }, parent: ''),
      throwsA(isA<ClientFailure>()),
    );
    for (final reply in [
      {...summary(), 'restricted': true},
      result({'turn_id': 'wrong', 'files': []}),
      result({
        'files': [null],
      }),
      result({'files': 'invalid'}),
      {
        'result': {
          'value': {
            'data': {'files': []},
          },
        },
      },
    ]) {
      expect(
        () => checkedChange(reply, 't', summary: true),
        throwsA(isA<ClientFailure>()),
      );
    }
  });
}
