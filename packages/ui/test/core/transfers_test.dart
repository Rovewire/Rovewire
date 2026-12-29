import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/client.dart';
import 'package:rovewire_ui/src/files/transfers.dart';
import '../support/hub.dart';
import 'session_test.dart' show Desk, fails;

void main() {
  late Desk desk;
  late Hub hub;
  late Transfers files;
  final content = Uint8List.fromList(utf8.encode('附件\n'));
  final hash = sha256.convert(content).toString();
  final meta = <String, dynamic>{
    'resource_id': 'r1',
    'kind': 'file',
    'media_type': 'application/octet-stream',
    'availability': 'available',
    'name': 'note.txt',
    'sha256': hash,
    'bytes': content.length,
  };
  PickedFile picked() =>
      PickedFile('note.txt', content.length, () async => content);
  setUp(() {
    hub = Hub();
    desk = Desk(hub, MemoryStore());
    files = Transfers(desk.session, const ClientPlatform());
    final value = hub.snapshots['binding-a']!;
    value['attachmentPolicy'] = {'images': true, 'files': true};
    final caps = object(object(value['capabilities'])['operations']);
    caps['resource.read'] = {'enabled': true};
  });
  tearDown(() {
    files.dispose();
    desk.dispose();
  });
  testWidgets(
    'a history echo inherits verified upload metadata only in its own grant',
    (t) async {
      await desk.run(t);
      hub.handle = (r) => r.endpoint == Endpoint.upload ? meta : null;
      await files.pick([picked()]);
      final version = desk.session.selection;
      const echo = <String, dynamic>{
        'resourceId': 'r1',
        'type': 'file',
        'availability': 'available',
      };
      expect(files.nameFor(echo, version), 'note.txt');
      expect(await files.read(echo, version: version), content);
      for (final conflict in [
        {'resourceId': 'other'},
        {'type': 'image'},
        {'sha256': 'f' * 64},
        {'bytes': 1},
        {'size': 1},
        {'restricted': true},
        {'unavailable': true},
        {'availability': 'restricted'},
        {'mime': 'image/png'},
      ]) {
        await expectLater(
          files.read({...echo, ...conflict}, version: version),
          fails('grant_denied'),
        );
      }
      await desk.session.open(hub.rows[1]);
      await expectLater(
        files.read(echo, version: desk.session.selection),
        fails('grant_denied'),
      );
      expect(files.inbox, isEmpty);
    },
  );
  testWidgets('picker cancellation and oversized batches perform no file IO', (
    t,
  ) async {
    await desk.run(t);
    expect(await files.pick([]), isEmpty);
    var reads = 0;
    final huge = PickedFile('large', 8 * 1024 * 1024 + 1, () async {
      reads++;
      return content;
    });
    await expectLater(files.pick([huge]), fails('payload_too_large'));
    await expectLater(
      files.pick(List.filled(9, picked())),
      fails('payload_too_large'),
    );
    await expectLater(
      files.pick([PickedFile('../other', content.length, () async => content)]),
      fails('invalid_request'),
    );
    expect(reads, 0);
    expect(hub.requests.where((r) => r.endpoint == Endpoint.upload), isEmpty);
  });
  testWidgets(
    'validate a transfer, preview locally, remove and re-select with the original grant',
    (t) async {
      await desk.run(t);
      hub.handle = (r) {
        if (r.endpoint != Endpoint.upload) return null;
        expect(r.body['sha256'], hash);
        expect(base64Decode(r.body['data']), content);
        return meta;
      };
      await files.pick([picked()]);
      expect(desk.session.attachments, [meta]);
      final original = desk.session.selection;
      expect(await files.read(meta, version: original), content);
      await files.select('binding-a', 'r1', false);
      expect(desk.session.attachments, isEmpty);
      await files.select('binding-a', 'r1', true);
      expect(desk.session.attachments, [meta]);
      await desk.session.open(hub.rows[1]);
      expect(files.inbox, isEmpty);
      expect(desk.session.attachments, isEmpty);
      await expectLater(files.read(meta, version: original), fails('changed'));
      await expectLater(
        files.read(meta, version: desk.session.selection),
        fails('grant_denied'),
      );
    },
  );
  testWidgets('a delayed upload cannot populate a different selection', (
    t,
  ) async {
    await desk.run(t);
    final delivery = Completer<Json>();
    hub.handle = (r) => r.endpoint == Endpoint.upload ? delivery.future : null;
    final pending = files.pick([picked()]);
    await t.pump();
    expect(files.uploading, true);
    await desk.session.open(hub.rows[1]);
    delivery.complete(meta);
    await expectLater(pending, fails('changed'));
    expect(desk.session.attachments, isEmpty);
    expect(files.inbox, isEmpty);
  });
  testWidgets(
    'history chunks are bound, bounded, and rehashed. Malformed bytes fail closed',
    (t) async {
      await desk.run(t);
      var bad = false;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.readResource) return null;
        expect(r.body['target'], {
          'binding_id': 'binding-a',
          'session_id': 'session-a',
        });
        expect(r.body['op'], 'resource.read');
        final body = object(r.body['body']);
        expect(body['expected_sha256'], hash);
        final offset = int.parse(body['offset']);
        final next = offset == 0 ? 2 : content.length;
        final bytes = content.sublist(offset, next);
        if (bad) bytes[0] ^= 1;
        return {
          'body': {
            'method': 'host_exchange',
            'data': {
              'request_id': r.body['request_id'],
              'op': r.body['op'],
              'revision': 3,
              'result': {
                'data': base64Encode(bytes),
                'offset': '$offset',
                'next_offset': '$next',
                'eof': next == content.length,
                'sha256': hash,
              },
            },
          },
        };
      };
      await expectLater(
        files.read({
          ...meta,
          'availability': 'restricted',
        }, version: desk.session.selection),
        fails('grant_denied'),
      );
      await expectLater(
        files.read({
          ...meta,
          'bytes': 99999999,
        }, version: desk.session.selection),
        fails('grant_denied'),
      );
      expect(await files.read(meta, version: desk.session.selection), content);
      bad = true;
      await expectLater(
        files.read(meta, version: desk.session.selection),
        fails('invalid_response'),
      );
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.readResource),
        hasLength(4),
      );
    },
  );
}
