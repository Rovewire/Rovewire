import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/client.dart';
import '../shared/lib/channel.dart';
import '../shared/lib/response.dart';
import '../shared/lib/profile.dart';

final _end = Uint8List(0);
const _ok = 'HTTP/1.1 200 OK\r\nConnection: close\r\n';
const _json = '${_ok}Content-Type: application/json; charset=utf-8\r\n';
const _sse = '${_ok}Content-Type: text/event-stream\r\n\r\n';
const _id = '11111111-2222-4333-8444-555555555555';
const _hello = 'event: hello\ndata: {"id":"$_id","revision":3}\n\n';

Matcher code(String name) =>
    isA<ClientFailure>().having((e) => e.code, 'code', name);

class Host {
  final requests = <String>[];
  final blocked = <int, Completer<Uint8List>>{};
  final reached = Completer<void>();
  bool hold = false;
  String events = _hello;
  String response = '${_json}Content-Length: 11\r\n\r\n{"ok":true}';
  Future<Uint8List?> send(MethodCall call) async {
    final args = call.arguments as Map;
    final id = args['id'] as int;
    final event = args['lane'] == 0;
    if (call.method == 'cancel') {
      blocked.remove(id)?.complete(_end);
      return null;
    }
    if (call.method == 'begin') {
      requests.add(utf8.decode(args['bytes'] as Uint8List));
      if (event) return utf8.encode('$_sse$events');
      if (!hold) return utf8.encode(response);
    } else if (!event) {
      return _end;
    }
    final wait = blocked[id] = Completer<Uint8List>();
    if (blocked.length == 6 && !reached.isCompleted) reached.complete();
    return wait.future;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late DesktopChannel channel;
  late Host host;
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  setUp(() {
    host = Host();
    channel = DesktopChannel();
    messenger.setMockMethodCallHandler(channel.transport, host.send);
  });
  tearDown(() async {
    await channel.close();
    messenger.setMockMethodCallHandler(channel.transport, null);
  });

  test(
    'only fresh completion IDs reach the desktop notification sink',
    () async {
      var count = 0;
      await channel.close();
      channel = DesktopChannel(onCompletion: () => count++);
      const notice = 'event: turn.completed\ndata: {"id":"$_id"}\n\n';
      const next = 'event: changed\ndata: {"binding_id":"session"}\n\n';
      host.events =
          _hello.replaceFirst(
            '"revision":3',
            '"revision":4,"capability":"host_session_v1_r4"',
          ) +
          notice +
          notice +
          notice.replaceAll(_id, 'bad') +
          notice
              .replaceAll('"id":', '"title":"hidden","id":')
              .replaceAll('11111111', '22222222') +
          next;
      for (var i = 0; i < 2; i++) {
        final stream = StreamIterator(channel.connect());
        expect(await stream.moveNext(), true);
        expect(stream.current.type, 'hello');
        expect(await stream.moveNext(), true);
        expect(stream.current.type, 'changed');
        expect(count, 1);
        await stream.cancel();
      }
    },
  );

  test('a mismatched capability cannot establish the desktop stream', () async {
    host.events = _hello.replaceFirst(
      '"revision":3',
      '"revision":4,"capability":"host_session_v1_r3"',
    );
    await expectLater(channel.connect().first, throwsA(code('incompatible')));
  });

  test(
    'native controls stay out of data frames and a live hello is mandatory',
    () async {
      final status = ClientRequest(Endpoint.status);
      await expectLater(
        channel.request(status),
        throwsA(code('session_required')),
      );
      final events = StreamIterator(channel.connect());
      expect(await events.moveNext(), true);
      expect(events.current.data['id'], _id);
      expect((await channel.request(status))['ok'], true);
      await channel.request(
        ClientRequest(Endpoint.connections, body: {'name': '观测站'}),
      );
      expect(host.requests[0], startsWith('GET /api/events HTTP/1.0'));
      expect(host.requests[1], contains('X-Rovewire-Client: $_id\r\n'));
      final parts = host.requests[2].split('\r\n\r\n');
      expect(parts.last, '{"name":"观测站"}');
      expect(
        parts.first,
        contains('Content-Length: ${utf8.encode(parts.last).length}'),
      );
      expect(host.requests.join(), isNot(contains('X-Rovewire-Session')));
      await events.cancel();
      await expectLater(
        channel.request(status),
        throwsA(code('session_required')),
      );
    },
  );

  test(
    'a reconnect invalidates in-flight writes and unsent work without replay',
    () async {
      final first = StreamIterator(channel.connect());
      await first.moveNext();
      host.hold = true;
      final calls = List.generate(
        7,
        (i) => expectLater(
          channel.request(ClientRequest(Endpoint.connections, body: {'i': i})),
          throwsA(
            isA<ClientFailure>().having(
              (e) => e.unknown,
              'outcome uncertain',
              i < 5,
            ),
          ),
        ),
      );
      await host.reached.future;
      final second = StreamIterator(channel.connect());
      await Future.wait(calls);
      await second.moveNext();
      expect(host.requests.where((s) => s.startsWith('POST')).length, 5);
      host.hold = false;
      expect(await channel.request(ClientRequest(Endpoint.status)), {
        'ok': true,
      });
      await first.cancel();
      await second.cancel();
    },
  );

  test(
    'partial, extra and incorrectly framed write replies are never accepted',
    () async {
      final events = StreamIterator(channel.connect());
      await events.moveNext();
      for (final raw in [
        '${_json}Content-Length: 3\r\n\r\n{}',
        '${_json}Content-Length: 2\r\n\r\n{}x',
        '${_json}Transfer-Encoding: chunked\r\n\r\n{}',
        '${_json}Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}',
      ]) {
        host.response = raw;
        await expectLater(
          channel.request(ClientRequest(Endpoint.connections)),
          throwsA(
            isA<ClientFailure>().having((e) => e.unknown, 'unknown', true),
          ),
        );
      }
      await events.cancel();
    },
  );

  test(
    'UTF-8 event and header boundaries can fall between any two bytes',
    () async {
      final buffer = utf8.encode(
        '$_sse: ping\n\n${_hello}event: changed\ndata: {"text":"浮标🌊"}\n\n',
      );
      int i = 0;
      Future<Uint8List> next() async => Uint8List.sublistView(buffer, i, ++i);
      final events = await ReplyReader(
        next,
      ).events(await next()).take(2).toList();
      expect(events.first.data['id'], _id);
      expect(events.last.data['text'], '浮标🌊');
    },
  );

  test(
    'desktop journal misses never hide a pending write or a restart',
    () async {
      final root = await Directory.systemTemp.createTemp('rw-journal-');
      addTearDown(() => root.delete(recursive: true));
      final profile = DesktopProfile(root);
      for (final key in ['pending-abc', 'outgoing-abc']) {
        expect(await profile.read(key), isNull);
        expect(await profile.read(key), isNull);
        await profile.write(key, '{"n":1}');
        expect(await profile.read(key), '{"n":1}');
        await profile.write(key, null);
        expect(await profile.read(key), isNull);
        final pendingRead = profile.read('pending-$key');
        await profile.write('pending-$key', '{"n":2}');
        await pendingRead;
        expect(await profile.read('pending-$key'), '{"n":2}');
        expect(await DesktopProfile(root).read('pending-$key'), '{"n":2}');
        await profile.write(key, '{"n":3}');
        expect(await DesktopProfile(root).read(key), '{"n":3}');
      }
    },
  );

  test(
    'nested desktop profiles keep Unicode and long paths across a restart',
    () async {
      final root = await Directory.systemTemp.createTemp('rw-path-');
      addTearDown(() => root.delete(recursive: true));
      final native = Platform.isWindows && !root.path.startsWith(r'\\')
          ? r'\\?\' + root.path
          : root.path;
      final deep = Directory(
        [
          native,
          for (var i = 0; i < 18; i++) '工作区 #$i 文件与消息 100%',
        ].join(Platform.pathSeparator),
      );
      expect(deep.path.length, greaterThan(320));
      await deep.create(recursive: true);
      final profile = DesktopProfile(deep);
      const key = 'pending-long-workspace';
      expect(await profile.read(key), isNull);
      await profile.write(key, '{"n":1}');
      await profile.write(key, '{"n":2}');
      final reopened = DesktopProfile(deep);
      expect(await reopened.read(key), '{"n":2}');
      await reopened.write(key, null);
      expect(await DesktopProfile(deep).read(key), isNull);
    },
  );

  test(
    'profile roundtrip, replacement, deletion and link boundaries',
    () async {
      final root = await Directory.systemTemp.createTemp('rw-record-');
      addTearDown(() => root.delete(recursive: true));
      final profile = DesktopProfile(root);
      await profile.write('preferences-v1', '{"mode":"dark"}');
      await profile.write('preferences-v1', '{"mode":"light"}');
      expect(
        await DesktopProfile(root).read('preferences-v1'),
        '{"mode":"light"}',
      );
      await expectLater(
        profile.write('../escape', 'x'),
        throwsA(code('storage')),
      );
      final dir = Directory.fromUri(root.uri.resolve('workbench/'));
      expect(await dir.list().length, 1);
      await profile.write('preferences-v1', null);
      expect(await profile.read('preferences-v1'), null);
      expect(await dir.list().isEmpty, true);
      if (!Platform.isWindows) {
        final link = Link.fromUri(dir.uri.resolve('rw-layout-v1.json'));
        await link.create('other');
        await expectLater(profile.read('layout-v1'), throwsA(code('storage')));
      }
    },
  );
}
