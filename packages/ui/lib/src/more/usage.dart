import '../core/channel.dart';

/// Aggregate for one local calendar day and one agent application.
class TokenDay {
  const TokenDay({
    required this.day,
    required this.agent,
    required this.tokens,
  });

  final DateTime day;
  final String agent;
  final int tokens;
}

String _date(DateTime value) => value.toIso8601String().split('T').first;

Stream<List<TokenDay>> loadTokenDays(
  ClientApi api,
  DateTime start,
  DateTime end,
) async* {
  String? cursor;
  final epoch = api.epoch;
  do {
    if (api.epoch != epoch) throw const ClientFailure('changed');
    final response = await api.call(
      ClientRequest(
        Endpoint.usage,
        query: {
          'start': _date(start),
          'end': _date(end),
          if (cursor != null) 'cursor': cursor,
        },
      ),
    );
    final next = response['cursor'];
    if (next != null && (next is! String || next.isEmpty || next == cursor)) {
      throw const ClientFailure('invalid_response');
    }
    cursor = next as String?;
    yield _readDays(response['days'], start, end);
  } while (cursor != null);
}

List<TokenDay> _readDays(Object? days, DateTime start, DateTime end) {
  if (days is! List) throw const ClientFailure('invalid_response');
  return days.map((row) {
    if (row case {
      'day': String label,
      'agent': String agent,
      'tokens': int n,
    }) {
      final day = DateTime.tryParse(label);
      if (day != null &&
          _date(day) == label &&
          !day.isBefore(start) &&
          day.isBefore(end) &&
          agent.isNotEmpty &&
          n >= 0) {
        return TokenDay(day: day, agent: agent, tokens: n);
      }
    }
    throw const ClientFailure('invalid_response');
  }).toList();
}
