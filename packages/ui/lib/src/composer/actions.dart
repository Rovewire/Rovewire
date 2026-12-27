import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';
import 'composer_data.dart';

/// The owner verifies request identity and installs the returned snapshot.
/// Only affirmative admission allows the editor to clear its submitted text.
class ComposerResult {
  ComposerResult.fromResponse(String op, Json response) {
    final snapshot = object(response['snapshot']);
    final result = object(response['result']);
    final receipt = object(result['receipt']);
    if (response['effect'] == 'unknown' ||
        receipt['effect'] == 'unknown' ||
        response['code'] == 'outcome_unknown') {
      throw const ClientFailure('outcome_unknown', unknown: true);
    }
    if (response['status'] == 'error' ||
        response['effect'] == 'none' ||
        receipt['effect'] == 'none') {
      throw ClientFailure.response(response, 400);
    }
    if (snapshot.isNotEmpty) readback = ComposerData.fromSnapshot(snapshot);
    if (op == 'pending' || op == 'snapshot' || op == 'fork') {
      if (readback == null && object(response['session']).isEmpty)
        throw const ClientFailure('invalid_response');
      return;
    }
    final accepted = switch ((receipt['state'], receipt['effect'])) {
      ('completed', 'applied') || ('accepted', 'admitted') => true,
      ('queued', 'admitted') => op == 'submit',
      _ => false,
    };
    if (!accepted) throw const ClientFailure('outcome_unknown', unknown: true);
  }
  ComposerData? readback;
}

String commandArgument(String command, String text) {
  final prefix = '/$command ';
  return text.startsWith(prefix) ? text.substring(prefix.length) : '';
}

typedef CommandCall = ({String id, String arguments});
CommandCall? parseCommand(String text) {
  final match = RegExp(r'^/([^\s]+)(?:\s+([\s\S]*))?$').firstMatch(text.trim());
  if (match == null) return null;
  return (id: match[1]!, arguments: match[2]?.trim() ?? '');
}
