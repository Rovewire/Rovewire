import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/timeline/changes.dart';

const version = {'turn_id': 't', 'change_id': 'change', 'revision': '12'};
const summary = {
  ...version,
  'files': [
    {'file_id': 'f', 'path': 'dir/one.txt', 'added': 9, 'deleted': 0},
    {'file_id': 'b', 'binary': true},
    {'file_id': 'l', 'oversized': true},
  ],
};
Json reply(Json data) => {
  'result': {
    'value': {'data': data, 'availability': 'available'},
  },
};

void main() {
  test('hunks, counts, unsupported file kinds and exact payload', () async {
    var reads = 0;
    final reader = ChangeReader('t', true, (action, payload) async {
      if (action == 'summary') {
        expect(payload, {'seq': 't'});
        return reply(summary);
      }
      expect(action, 'diff');
      expect(payload, {'seq': 't', 'index': 0});
      reads++;
      return reply({
        ...version,
        'file_id': 'f',
        'hunks': [
          {
            'oldStart': 1,
            'oldLines': 1,
            'newStart': 2,
            'newLines': 1,
            'lines': [
              '-old',
              {'text': '+new'},
              '',
            ],
          },
        ],
        'truncated': true,
      });
    }, () {});
    await reader.load();
    for (final i in [-1, 0, 0, 1, 2, 3]) {
      await reader.open(i);
    }
    expect(reads, 1);
    expect(reader.summary!.files.first.deleted, 0);
    expect(reader.summary!.files.first.directory, 'dir/');
    expect(reader.diffs[0]!.text, '@@ -1,1 +2,1 @@\n-old\n+new\n');
    expect(reader.diffs[0]!.partial, isTrue);
  });
  test(
    'turn, list, revision and file mismatches retire all previous previews',
    () async {
      for (final mismatch in <Json>[
        {'turn_id': 'u'},
        {'revision': null},
        {'change_id': 'other'},
        {'file_id': 'other'},
      ]) {
        var summaries = 0;
        final reader = ChangeReader('t', true, (action, body) async {
          if (action == 'summary') {
            summaries++;
            return reply(summary);
          }
          return reply({
            ...version,
            'file_id': 'f',
            'diff': 'wrong',
            ...mismatch,
          });
        }, () {});
        await reader.load();
        await reader.open(0);
        expect(reader.diffs, isEmpty);
        expect(reader.notice, contains('已变化'));
        expect(summaries, 2);
      }
    },
  );
  test(
    'restore an evicted summary at most once and only for the same revision',
    () async {
      for (final fresh in [
        summary,
        {...summary, 'revision': '13'},
      ]) {
        var reads = 0, loads = 0;
        final reader = ChangeReader('t', true, (action, body) async {
          if (action == 'summary') return reply(++loads == 1 ? summary : fresh);
          if (++reads == 1) throw const ClientFailure('invalid_request');
          return reply({...version, 'diff': 'ok'});
        }, () {});
        await reader.load();
        await reader.open(0);
        expect(reads, fresh == summary ? 2 : 1);
        expect(reader.diffs[0]?.text, fresh == summary ? 'ok' : null);
      }
    },
  );
  test(
    'late failures after close and disposal cannot retry or redraw',
    () async {
      for (final dispose in [false, true]) {
        final pending = Completer<Json>();
        var reads = 0, draws = 0;
        final reader = ChangeReader(
          't',
          true,
          (action, body) async {
            reads++;
            return action == 'summary' ? reply(summary) : pending.future;
          },
          () {
            draws++;
          },
        );
        await reader.load();
        final open = reader.open(0);
        if (dispose) {
          reader.dispose();
        } else {
          reader.close(0);
        }
        final before = draws;
        pending.completeError(const ClientFailure('invalid_request'));
        await open;
        expect(reader.diffs, isEmpty);
        expect(draws, before);
        expect(reads, 2);
      }
    },
  );
  test(
    'malformed summaries fail closed without reindexing files or exposing messages',
    () async {
      for (final value in <Json>[
        {...summary, 'turn_id': 'u'},
        {
          'files': [
            null,
            {'file_id': 'b'},
          ],
        },
      ]) {
        final reader = ChangeReader(
          't',
          true,
          (a, b) async => reply(value),
          () {},
        );
        await reader.load();
        expect(reader.summary, isNull);
        expect(reader.issue, isNotEmpty);
      }
      for (final error in [
        Exception('private'),
        const ClientFailure('permission_denied'),
        const ClientFailure('payload_too_large'),
      ]) {
        final reader = ChangeReader(
          't',
          true,
          (a, b) async => throw error,
          () {},
        );
        await reader.load();
        expect(reader.issue, isNot(contains('private')));
        expect(reader.issue, isNotEmpty);
      }
    },
  );
}
