import 'dart:async';

import 'package:flutter/gestures.dart'
    show PointerDeviceKind, PointerScrollEvent;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/drafts.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/core/storage.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/timeline/timeline.dart';

import 'view_test.dart' show Pane, session, text, transcript;

class _Store implements ClientStorage {
  final entries = <String, String>{};
  @override
  Future<String?> read(String key) async => entries[key];
  @override
  Future<void> write(String key, String? value) async {
    if (value == null) {
      entries.remove(key);
    } else {
      entries[key] = value;
    }
  }
}

Json _window(
  List<Json> rows, {
  String? live,
  String? before,
  String key = 's',
}) => {
  ...session(rows, more: before != null, live: live, key: key),
  'cut': rows.last['cursor'],
  if (before != null) 'next': before,
};

Json _target(List<Json> rows, {String id = 'user:id:u9', double offset = 12}) {
  final data = TimelineData.fromSnapshot(_window(rows), instance: 'app');
  return {
    'v': 1,
    'id': id,
    'offset': offset,
    'follow': false,
    'view': data.bookmarkView,
    'tail': data.bookmarkTail,
  };
}

void main() {
  testWidgets(
    'a reply during lazy tail layout does not save a reading position',
    (t) async {
      final pane = Pane();
      final rows = transcript(6);
      // The longer opening answers make the initial extent estimate too high.
      for (final item in rows.take(7)) {
        if (item['kind'] == 'assistant') item['text'] = 'line\n' * 5;
      }
      await pane.show(t, _window(rows), reduced: false, settle: false);
      await t.pump(const Duration(milliseconds: 16));
      await t.pump(const Duration(milliseconds: 70));
      await pane.show(
        t,
        _window([...rows, ...transcript(3, from: 6)]),
        reduced: false,
      );
      expect(pane.reader.following, isTrue);
      expect(pane.reader.unread, isFalse);
      expect(pane.reader.readBookmark(), {'v': 1, 'follow': true});
      expect(pane.scroll.position.extentAfter, lessThan(1));
      expect(text('answer-8'), findsOneWidget);
      expect(pane.saved.where((v) => v['follow'] == false), isEmpty);
    },
  );

  testWidgets(
    'position fields round trip on their own without persisting extra fields',
    (tester) async {
      final local = LocalRecords(_Store());
      final editors = EditorRecords(local);
      final record = await editors.open('stable');
      final mark = {
        ..._target(transcript(50), offset: -18.25),
        'position': '9007199254740995',
      };
      for (final invalid in [
        '0',
        '01',
        '-1',
        '12.5',
        '12345678901234567890',
        'text',
        123,
        null,
      ]) {
        expect(
          readingBookmark({...mark, 'position': invalid}),
          isNot(contains('position')),
        );
      }
      expect(
        readingBookmark({...mark}..remove('view')),
        isNot(contains('position')),
      );
      editors.rememberBookmark(record, {
        ...mark,
        'term': 'ignored',
        'grant': 'ignored',
      });
      await editors.flush();
      final first = await local.read(recordKey('draft', 'stable'));
      expect(
        first.keys,
        unorderedEquals([
          'text',
          'cursor',
          'anchor',
          'offset',
          'follow',
          'readingView',
          'readingTail',
          'readingPosition',
        ]),
      );
      expect(first.toString(), isNot(contains('ignored')));
      expect(first.toString(), isNot(contains('view-s')));
      editors.rememberBookmark(record, {...mark, 'unread': true});
      expect(record.dirty, isTrue);
      await editors.flush();
      final restored = EditorRecord(
        'stable',
        await local.read(recordKey('draft', 'stable')),
      );
      expect(restored.bookmark, {...mark, 'unread': true});
      editors.rememberBookmark(record, {'v': 1, 'follow': true});
      await editors.flush();
      expect(await local.read(recordKey('draft', 'stable')), isEmpty);
      for (final bad in <Json>[
        {'id': 'a' * 257},
        {'id': 'x\ny'},
        {'offset': double.nan},
        {'offset': double.infinity},
        {'offset': -100001},
        {'v': 2},
        {'tail': 'private'},
        {'view': 'unknown'},
      ]) {
        final reader = TimelineController()..restoreBookmark({...mark, ...bad});
        expect(reader.readBookmark(), {'v': 1, 'follow': true});
        reader.dispose();
      }
      editors.dispose();
      local.dispose();
    },
  );

  testWidgets(
    'A to B to A reopens a preceding page, restores row 20 and detects an unseen reply',
    (tester) async {
      final all = transcript(50);
      final latest = all.skip(50).toList();
      final local = LocalRecords(_Store());
      final a = Pane();
      final editors = EditorRecords(local);
      final record = await editors.open('stable-A');
      editors.edit(record, '本地输入', 2);
      a.onSave = (value) => editors.rememberBookmark(record, value);
      await a.show(tester, _window(all));
      expect(a.reader.locateEvent(cursor: '20'), isTrue);
      await tester.pumpAndSettle();
      final p = a.scroll.position;
      a.scroll.jumpTo(p.pixels - 15);
      await tester.pumpAndSettle();
      final y = tester.getTopLeft(text('answer-9')).dy;
      expect(y, inInclusiveRange(54, 190));
      expect(record.bookmark['id'], 'assistant:id:a9');
      expect(a.reader.unread, isFalse);
      final before = a.reader.readBookmark();
      await editors.flush();
      final b = Pane();
      await b.show(tester, _window(transcript(3), key: 'B'));
      expect(b.reader.following, isTrue);
      expect((await editors.open('stable-B')).bookmark['follow'], isTrue);
      expect(a.reader.readBookmark(), before);
      final fresh = EditorRecords(local);
      final saved = await fresh.open('stable-A');
      expect(saved.text, '本地输入');
      final returning = Pane();
      returning.onSave = (value) => fresh.rememberBookmark(saved, value);
      final gate = Completer<void>();
      var reads = 0;
      returning.load = () {
        reads++;
        return gate.future;
      };
      returning.reader.restoreBookmark(saved.bookmark);
      await returning.show(tester, _window(latest, before: '51', live: 'new'));
      expect(reads, 1);
      expect(returning.reader.readBookmark()['id'], before['id']);
      expect(returning.reader.following, isFalse);
      expect(returning.saved, isEmpty);
      await returning.show(
        tester,
        _window(latest, before: '51', live: 'new stream'),
        loadingOlder: true,
      );
      expect(reads, 1);
      gate.complete();
      await returning.show(tester, _window(all, live: 'new stream'));
      expect(tester.getTopLeft(text('answer-9')).dy, closeTo(y, 1));
      expect(returning.reader.unread, isTrue);
      expect(text('有新消息'), findsOneWidget);
      expect(saved.bookmark['unread'], isTrue);
      expect(saved.bookmark['offset'], closeTo(before['offset'] as double, 1));
      await fresh.flush();
      final reopened = EditorRecord(
        'stable-A',
        await local.read(recordKey('draft', 'stable-A')),
      );
      expect(reopened.unread, isTrue);
      final restart = Pane();
      restart.reader.restoreBookmark(reopened.bookmark);
      restart.onSave = (value) => fresh.rememberBookmark(saved, value);
      await restart.show(tester, _window(all, live: 'new stream'));
      expect(text('有新消息'), findsOneWidget);
      expect(tester.getTopLeft(text('answer-9')).dy, closeTo(y, 1));
      await tester.tap(text('有新消息'));
      await tester.pumpAndSettle();
      expect(restart.reader.following, isTrue);
      expect(restart.reader.unread, isFalse);
      expect(saved.bookmark, {'v': 1, 'follow': true});
      expect(saved.text, '本地输入');
      await fresh.flush();
      expect(
        (await local.read(recordKey('draft', 'stable-A'))).keys,
        unorderedEquals(['text', 'cursor', 'follow', 'offset']),
      );
      await tester.pumpWidget(const SizedBox.shrink());
      fresh.dispose();
      editors.dispose();
      local.dispose();
    },
  );

  testWidgets(
    'changing view, epoch or losing the row discards a stale anchor safely',
    (tester) async {
      final all = transcript(50);
      final recent = all.skip(50).toList();
      final record = {..._target(all), 'unread': true};
      for (final change in <Json>[
        {'viewId': 'other'},
        {'epoch': '2'},
      ]) {
        final pane = Pane();
        var reads = 0;
        pane.load = () async {
          reads++;
        };
        pane.reader.restoreBookmark(record);
        await pane.show(tester, {..._window(all, before: '1'), ...change});
        expect(pane.reader.following, isTrue);
        expect(pane.reader.unread, isFalse);
        expect(pane.scroll.position.extentAfter, lessThan(1));
        expect(reads, 0);
      }
      final pane = Pane();
      final gate = Completer<void>();
      pane.load = () => gate.future;
      pane.reader.restoreBookmark(record);
      await pane.show(tester, _window(recent, before: '51'));
      gate.complete();
      await pane.show(
        tester,
        _window(all.where((row) => row['messageId'] != 'u9').toList()),
      );
      expect(pane.reader.readBookmark(), {'v': 1, 'follow': true});
      expect(pane.scroll.position.extentAfter, lessThan(1));
      expect(pane.reader.unread, isFalse);
      expect(pane.saved.last, {'v': 1, 'follow': true});
    },
  );

  testWidgets(
    'an advancing window refetches the reading row without following the live tail',
    (tester) async {
      final pane = Pane();
      final all = transcript(42);
      final initial = all.take(50).toList();
      await pane.show(tester, _window(initial));
      pane.reader.locateMessage(ordinal: 10);
      await tester.pumpAndSettle();
      final before = pane.reader.readBookmark();
      final y = tester.getTopLeft(text('question-9')).dy;
      final gate = Completer<void>();
      var requests = 0;
      pane.load = () {
        requests++;
        return gate.future;
      };
      await pane.show(tester, _window(all.skip(34).toList(), before: '35'));
      expect(requests, 1);
      expect(pane.reader.following, isFalse);
      expect(pane.reader.readBookmark()['id'], before['id']);
      expect(pane.reader.unread, isTrue);
      gate.complete();
      await pane.show(tester, _window(all));
      expect(tester.getTopLeft(text('question-9')).dy, closeTo(y, 1));
      expect(text('有新消息'), findsOneWidget);
      expect(requests, 1);
    },
  );

  testWidgets(
    'offline and in-flight history requests do not cause duplicate reads',
    (tester) async {
      final pane = Pane();
      final all = transcript(50);
      final latest = _window(all.skip(50).toList(), before: '51');
      var reads = 0;
      final gate = Completer<void>();
      pane.load = () {
        reads++;
        return gate.future;
      };
      pane.reader.restoreBookmark(_target(all));
      await pane.show(tester, latest, ready: false);
      expect(reads, 0);
      await pane.show(tester, latest, loadingOlder: true);
      expect(reads, 0);
      await pane.show(tester, latest);
      expect(reads, 1);
      pane.reader.scrollToBottom();
      await tester.pumpAndSettle();
      gate.complete();
      await pane.show(tester, _window(all));
      expect(pane.reader.following, isTrue);
      expect(pane.scroll.position.extentAfter, lessThan(1));
      expect(reads, 1);
    },
  );

  testWidgets('a bound bookmark seeks to the distant row in one read', (
    tester,
  ) async {
    final pane = Pane();
    final all = transcript(50);
    final recent = transcript(25, from: 1002715);
    final seek = Completer<void>();
    final cursors = <String>[];
    pane.seek = (cursor) {
      cursors.add(cursor);
      return seek.future;
    };
    pane.load = () async => fail('a direct seek should not walk older pages');
    pane.reader.restoreBookmark({..._target(all), 'position': '19'});
    await pane.show(tester, _window(recent, before: '2005431'));
    expect(cursors, ['19']);
    seek.complete();
    await tester.pump();
    expect(pane.reader.following, isFalse);
    await pane.show(
      tester,
      _window([
        ...all,
        {'kind': 'historyGap', 'cursor': '101', 'until': '2005431'},
        ...recent,
      ]),
    );
    expect(pane.reader.following, isFalse);
    expect(text('question-9'), findsOneWidget);
    expect(pane.reader.readBookmark()['position'], '19');
    expect(cursors, ['19']);
  });
  testWidgets(
    'pager stops on failure, unchanged cursor and the eighth attempt',
    (tester) async {
      final recent = transcript(25, from: 25);
      for (final throws in [false, true]) {
        final pane = Pane();
        var reads = 0;
        pane.load = () async {
          reads++;
          if (throws) throw StateError('page unavailable');
        };
        pane.reader.restoreBookmark(_target(recent));
        await pane.show(tester, _window(recent, before: '51'));
        expect(reads, 1);
        expect(pane.reader.following, isTrue);
        expect(pane.scroll.position.extentAfter, lessThan(1));
      }
      final pane = Pane();
      final pages = <Completer<void>>[];
      pane.load = () {
        final pending = Completer<void>();
        pages.add(pending);
        return pending.future;
      };
      pane.reader.restoreBookmark(_target(recent));
      await pane.show(tester, _window(recent, before: '51'));
      for (int i = 1; i <= 8; i++) {
        expect(pages, hasLength(i));
        pages.last.complete();
        await pane.show(
          tester,
          _window(transcript(25 + i, from: 25 - i), before: '${51 - i * 2}'),
        );
      }
      expect(pages, hasLength(8));
      expect(pane.reader.following, isTrue);
      expect(pane.scroll.position.extentAfter, lessThan(1));
    },
  );

  testWidgets(
    'a gesture and a later view each supersede a pending page restore',
    (tester) async {
      final all = transcript(50), recent = all.skip(50).toList();
      final pane = Pane();
      final first = Completer<void>();
      pane.reader.restoreBookmark(_target(all));
      pane.load = () => first.future;
      await pane.show(tester, _window(recent, before: '51'));
      await tester.drag(find.byType(CustomScrollView), const Offset(0, 315));
      await tester.pumpAndSettle();
      final chosen = pane.reader.readBookmark();
      expect(chosen['follow'], isFalse);
      expect(chosen['id'], isNot('user:id:u9'));
      first.complete();
      await pane.show(tester, _window(all));
      expect(pane.reader.readBookmark()['id'], chosen['id']);
      expect(
        pane.reader.readBookmark()['offset'],
        closeTo(chosen['offset'] as double, 1),
      );
      final next = Completer<void>();
      final returning = Pane();
      returning.reader.restoreBookmark(_target(all));
      returning.load = () => next.future;
      await returning.show(tester, _window(recent, before: '51'));
      await returning.show(tester, _window(transcript(3), key: 'B'));
      next.complete();
      await tester.pumpAndSettle();
      expect(returning.reader.following, isTrue);
      expect(returning.reader.unread, isFalse);
      expect(text('question-9'), findsNothing);
    },
  );

  testWidgets(
    'a wheel interrupts an active stream, unread clears only at the end',
    (tester) async {
      final pane = Pane();
      final rows = transcript(22);
      Future<void> update(
        String live, {
        bool settle = false,
        bool reduced = false,
      }) => pane.show(
        tester,
        _window(rows, live: live),
        reduced: reduced,
        settle: settle,
      );
      await update('start', settle: true);
      await update('one\n' * 9);
      final p = pane.scroll.position;
      expect(p.extentAfter, greaterThan(100));
      await tester.pump(const Duration(milliseconds: 32));
      expect(p.isScrollingNotifier.value, isTrue);
      await tester.sendEventToBinding(
        PointerScrollEvent(
          kind: PointerDeviceKind.mouse,
          position: tester.getCenter(find.byType(CustomScrollView)),
          scrollDelta: const Offset(0, -180),
        ),
      );
      await tester.pumpAndSettle();
      expect(pane.reader.following, isFalse);
      final offset = p.pixels;
      pane.saved.clear();
      for (int i = 10; i < 15; i++) {
        await update('one\n' * i, settle: true);
        expect(p.pixels, closeTo(offset, 1));
        expect(pane.reader.unread, isTrue);
      }
      expect(pane.saved.where((v) => v['unread'] == true), hasLength(1));
      pane.scroll.jumpTo(p.maxScrollExtent - 18);
      await tester.pumpAndSettle();
      expect(pane.reader.unread, isTrue);
      expect(pane.reader.following, isFalse);
      pane.reader.scrollToBottom();
      await tester.pump(const Duration(milliseconds: 16));
      await update('one\n' * 17, reduced: true);
      expect(p.isScrollingNotifier.value, isFalse);
      expect(p.extentAfter, lessThan(1));
      await tester.pumpAndSettle();
      expect(pane.reader.unread, isFalse);
      expect(pane.reader.following, isTrue);
      await update('one\n' * 20, reduced: true);
      expect(p.isScrollingNotifier.value, isFalse);
      expect(p.extentAfter, lessThan(1));
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'active follow retargets a burst and search reuses history hits',
    (tester) async {
      final rows = transcript(28);
      final pane = Pane();
      await pane.show(tester, _window(rows, live: 'x'), reduced: false);
      for (var i = 2; i <= 12; i++) {
        await pane.show(
          tester,
          _window(rows, live: 'x\n' * i),
          settle: false,
          reduced: false,
        );
        await tester.pump(const Duration(milliseconds: 16));
      }
      await tester.pumpAndSettle();
      expect(pane.reader.following, isTrue);
      expect(pane.scroll.position.extentAfter, lessThan(1));
      pane.reader.openSearch('answer-');
      await tester.pumpAndSettle();
      expect(pane.reader.matchCount, 28);
      final bookmark = pane.reader.readBookmark();
      await pane.show(tester, _window(rows, live: 'answer- answer-'));
      expect(pane.reader.matchCount, 30);
      expect(pane.reader.readBookmark()['id'], bookmark['id']);
      await pane.show(tester, _window(rows, live: 'done'));
      expect(pane.reader.matchCount, 28);
      pane.reader.closeSearch();
      await tester.pumpAndSettle();
    },
  );
}
