import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/identity.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/timeline/timeline.dart';

import 'view_test.dart' show Pane, session, text, transcript;

const _tag = 'abc10000-aabb-4111-8888-aabbccddeeff';
const _another = 'abc20000-aabb-4111-8888-aabbccddeeff';

Json _tool(String id, int cursor, {String? output}) => {
  'kind': 'tool',
  'name': 'read',
  'cursor': '$cursor',
  'callId': id,
  'availability': 'available',
  if (output == null) ...{
    'status': 'running',
    'phase': 'start',
    'argumentsState': 'available',
    'arguments': {'filePath': '$id.md'},
  } else ...{
    'status': 'completed',
    'phase': 'end',
    'output': output,
  },
};

void main() {
  for (final width in [390.0, 489.0, 1440.0]) {
    testWidgets(
      'remote refresh preserves the reading row and cross-page tool identity at $width',
      (t) async {
        final pane = Pane();
        final history = transcript(50);
        // The two calls start on page one. A completes after B on page two.
        history[48] = _tool('A', 49);
        history[49] = _tool('B', 50);
        history[97] = _tool('B', 98, output: 'result B');
        history[98] = _tool('A', 99, output: 'result A');
        final newest = {
          ...session(history.skip(50).toList(), more: true, live: 'initial'),
          'host': 'lan-demo-pi',
          'hostRef': 'ref',
          'mode': 'continue',
          'workspaceId': 'w',
          'agentId': 'pi',
          'deviceId': 'd',
          'shareId': 'scope',
          'deviceInstance': 'process',
          'rowsTag': _tag,
          'cut': '100',
          'next': '51',
          'generation': 1,
        };
        var snapshot = SessionSnapshot(newest).prepend({
          'cut': '100',
          'rows': history.take(50).toList(),
          'hasMore': false,
        });
        await pane.show(t, snapshot.value, width: width);
        expect(pane.reader.locateEvent(cursor: '20'), isTrue);
        await t.pumpAndSettle();
        final anchor = text('answer-9');
        final start = t.getTopLeft(anchor).dy;
        final mark = pane.reader.readBookmark();
        expect(mark['id'], 'assistant:id:a9');
        final prior = pane.previous!.history;
        var maxDrift = 0.0;
        void verify() {
          final y = t.getTopLeft(anchor).dy;
          final drift = (y - start).abs();
          if (drift > maxDrift) maxDrift = drift;
          expect(drift, lessThanOrEqualTo(1));
          expect(pane.reader.following, isFalse);
          expect(pane.reader.readBookmark()['id'], mark['id']);
          expect(t.takeException(), isNull);
        }

        for (var i = 0; i < 24; i++) {
          final next = {
            ...newest,
            'generation': 2 + i,
            'rowsUnchanged': true,
            'drafts': [
              {'kind': 'agent', 'text': '新增一段流式答复' * (i + 1)},
            ],
          }..remove('rows');
          snapshot = snapshot.refresh(next);
          await pane.show(t, snapshot.value, width: width, settle: false);
          verify();
          expect(pane.previous!.history, same(prior));
          await t.pump();
          verify();
        }
        // Replace one result without changing the history cut. Old rows stay
        // visible and the update must land on A, never on the last seen call.
        final changed = history.skip(50).toList();
        changed[48] = _tool('A', 99, output: 'revised A');
        snapshot = snapshot.refresh({
          ...newest,
          'rows': changed,
          'generation': 26,
          'rowsTag': _another,
        });
        await pane.show(t, snapshot.value, width: width, settle: false);
        verify();
        await t.pumpAndSettle();
        verify();
        final steps = pane.previous!.history
            .whereType<TimelineGroup>()
            .expand((g) => g.steps)
            .where((s) => s.callId.isNotEmpty)
            .toList();
        expect(steps.map((s) => s.callId), ['A', 'B']);
        expect(steps.map((s) => s.output), ['revised A', 'result B']);
        expect(steps.first.argsFormatted, contains('A.md'));
        expect(steps.last.argsFormatted, contains('B.md'));
        // A later complete window advances its start by one, preserving the
        // formerly-first row exactly once in the expanded range.
        snapshot = snapshot.refresh({
          ...newest,
          'rows': [
            ...changed.skip(1),
            {'kind': 'user', 'text': '最新提问', 'cursor': '101'},
          ],
          'generation': 27,
          'cut': '101',
          'next': '52',
          'rowsTag': 'abc30000-aabb-4111-8888-aabbccddeeff',
        });
        await pane.show(t, snapshot.value, width: width);
        verify();
        final positions = objects(
          snapshot.value['rows'],
        ).map((r) => r['cursor']);
        expect(positions, [for (int i = 1; i <= 101; i++) '$i']);
        expect(maxDrift, 0, reason: 'unchanged layout at width $width');
        // A reader-initiated scroll must release the explicit anchor.
        pane.scroll.jumpTo(pane.scroll.position.pixels + 210);
        await t.pumpAndSettle();
        final afterScroll = pane.reader.readBookmark();
        expect(afterScroll['follow'], isFalse);
        expect(afterScroll['id'], isNot(mark['id']));
        expect(afterScroll['position'], isNot(mark['position']));

        // An updated result may revoke access to arguments from the earlier
        // page. A delayed response for the old window must not restore them.
        final redacted = objects(snapshot.value['rows']).skip(51).toList();
        redacted[47] = {
          ..._tool('A', 99, output: 'withheld'),
          'argumentsState': 'restricted',
          'availability': 'restricted',
        };
        final previous = snapshot.value;
        snapshot = snapshot.refresh({
          ...newest,
          'cut': '101',
          'next': '52',
          'rows': redacted,
          'generation': 28,
          'rowsTag': 'abc40000-aabb-4111-8888-aabbccddeeff',
        });
        expect(snapshot.refresh(previous), same(snapshot));
        await pane.show(t, snapshot.value, width: width);
        final restricted = pane.previous!.history
            .whereType<TimelineGroup>()
            .expand((g) => g.steps)
            .where((s) => s.callId.isNotEmpty)
            .toList();
        expect(restricted.map((s) => s.callId), ['A', 'B']);
        expect(restricted.first.argsRestricted, isTrue);
        expect(restricted.first.argsFormatted, isEmpty);
        expect(restricted.first.outputRestricted, isTrue);
        expect(restricted.first.output, isEmpty);
        expect(restricted.last.argsFormatted, contains('B.md'));
        expect(restricted.last.output, 'result B');
        expect(t.takeException(), isNull);
      },
    );
  }
}
