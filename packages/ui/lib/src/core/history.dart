import 'channel.dart';
import 'identity.dart';
import 'json.dart';

typedef HistoryRead = Future<Json> Function(String before);

// A restored page and the latest snapshot can be millions of rows apart.
// Keep the unloaded interval explicit. All bounds are journal cursors, never
// indexes into the visible rows (a page can contain filtered records).
class HistoryWindow {
  HistoryWindow(this.source, this.read);
  final SessionSnapshot source;
  final HistoryRead read;

  static BigInt _position(Object? value) {
    final text = string(value);
    if (!RegExp(r'^[1-9]\d{0,18}$').hasMatch(text)) {
      throw const ClientFailure('stale_cursor');
    }
    return BigInt.parse(text);
  }

  static BigInt _floor(Json page) =>
      page['hasMore'] == true ? _position(page['next']) : BigInt.one;

  Future<Json> _range(BigInt end) async {
    final page = await read(end.toString());
    final start = _floor(page);
    if (page['cut'] != source.value['cut'] ||
        page['rows'] is! List ||
        page['hasMore'] is! bool ||
        start >= end ||
        objects(page['rows']).any((row) {
          final cursor = _position(row['cursor']);
          return cursor < start || cursor >= end;
        })) {
      throw const ClientFailure('stale_cursor');
    }
    return page;
  }

  Json _gap(BigInt from, BigInt until) => {
    'kind': 'historyGap',
    'cursor': from.toString(),
    'until': until.toString(),
  };

  Future<SessionSnapshot> seek(String position) async {
    final target = _position(position);
    final ceiling = _floor(source.value);
    if (target >= ceiling) throw const ClientFailure('stale_cursor');
    final latest = objects(source.value['rows']);
    if (latest.any((r) => r['kind'] == 'historyGap')) {
      throw const ClientFailure('stale_cursor');
    }
    // Include context below the anchor unless a large record consumes the
    // byte budget. A dedicated read ending at the anchor then suffices.
    var end = target + BigInt.from(25);
    if (end > ceiling) end = ceiling;
    var page = await _range(end);
    if (_floor(page) > target) {
      end = target + BigInt.one;
      page = await _range(end);
    }
    return SessionSnapshot({
      ...source.value,
      'rows': [
        ...objects(page['rows']),
        if (end < ceiling) _gap(end, ceiling),
        ...latest,
      ],
      'next': page['next'],
      'hasMore': page['hasMore'],
      'expandedHistory': true,
    });
  }

  Future<SessionSnapshot> continueFromGap() async {
    final rows = objects(source.value['rows']);
    final index = rows.indexWhere((r) => r['kind'] == 'historyGap');
    if (index == -1) throw const ClientFailure('stale_cursor');
    final first = _position(rows[index]['cursor']);
    final until = _position(rows[index]['until']);
    if (first >= until || until > _position(source.value['cut'])) {
      throw const ClientFailure('stale_cursor');
    }
    var end = first + BigInt.from(50);
    if (end > until) end = until;
    // A reverse page may end early on its byte budget. Reduce the range
    // until it contains the next unread record. Never silently skip a hole.
    var page = await _range(end);
    while (_floor(page) > first) {
      end = first + ((end - first) >> 1);
      page = await _range(end);
    }
    return SessionSnapshot({
      ...source.value,
      'rows': [
        ...rows.take(index),
        for (final row in objects(page['rows']))
          if (_position(row['cursor']) >= first) row,
        if (end < until) _gap(end, until),
        ...rows.skip(index + 1),
      ],
    });
  }
}
