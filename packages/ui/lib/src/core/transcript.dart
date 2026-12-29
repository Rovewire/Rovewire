import 'json.dart';

// Access can change within a single transcript. Only negative field
// identities may cross that boundary, never a projected row or detail.
String transcriptScope(Json data, String instance) => identity([
  instance,
  for (final key in const [
    'host',
    'hostRef',
    'workspaceId',
    'key',
    'bindingId',
    'sessionId',
    'viewId',
    'epoch',
    'deviceId',
    'deviceInstance',
    'agentId',
    'shareId',
    'nativeHandle',
  ])
    string(data[key]),
]);

// R3 can omit the turn scope. When present, a reused call or block ID
// belongs to that attempt, including references inside assistant messages.
String transcriptId(Json row, String id, [Json? owner]) {
  if (id.isEmpty) return '';
  final turn =
      row['turnId'] ?? row['turn_id'] ?? owner?['turnId'] ?? owner?['turn_id'];
  final attempt =
      row['attemptId'] ??
      row['attempt_id'] ??
      owner?['attemptId'] ??
      owner?['attempt_id'];
  return turn == null && attempt == null
      ? Uri.encodeComponent(id)
      : identity([string(turn), string(attempt), id]);
}

String blockId(Json block, [Json? owner]) => transcriptId(
  block,
  string(block['blockId'], string(block['block_id'])),
  owner,
);

String toolId(Json row, [Json? owner]) =>
    transcriptId(row, string(row['callId'], string(row['call_id'])), owner);

bool _denied(Object? state) =>
    state != null && state != 'available' && state != 'not_recorded';

bool _private(Json row) =>
    row['is_secret'] == true || row['restricted'] == true;

bool _thought(Json row) =>
    row['kind'] == 'reasoning' || row['kind'] == 'thinking';

bool _tool(Json row) => row['kind'] == 'tool' || row['kind'] == 'tool_call';

// A sparse tool reference may have no recorded data. It is neither a
// disclosure nor a withdrawal of separate, previously authorized fields.
bool _hiddenInput(Json row) =>
    row['is_secret'] == true || _denied(row['argumentsState']);
bool _hiddenOutput(Json row) => _private(row) || _denied(row['availability']);

bool _hiddenThought(Json row, [Json? owner]) {
  final kind = row['reasoningKind'] ?? row['reasoning_kind'];
  return _hiddenOutput(row) ||
      kind != null && kind != 'public_summary' ||
      _thought(row) &&
          row['availability'] == null &&
          owner?['reasoningState'] != 'available';
}

// Preserve list identity on ordinary stream ticks. Never edit a transport
// map or a previous transcript in place.
Object? _filter(Object? raw, Json Function(Json) project) {
  if (raw is! List) return raw;
  List<Json>? changed;
  final items = objects(raw);
  for (var i = 0; i < items.length; i++) {
    final item = items[i];
    final next = project(item);
    if (!identical(item, next)) {
      changed ??= List<Json>.of(items);
      changed[i] = next;
    }
  }
  return changed ?? raw;
}

/// Only withdrawal identities survive a new live baseline. The owner must
/// start a new set for each authorized history view.
class TranscriptRestrictions {
  const TranscriptRestrictions() : _hidden = const {};
  const TranscriptRestrictions._(this._hidden);
  final Set<(String, String)> _hidden;
  bool get isEmpty => _hidden.isEmpty;

  (Json, TranscriptRestrictions) apply(Json data, {bool reuseRows = false}) {
    final readOnly = data['mode'] == 'read';
    final live = object(data['live']), controls = object(data['controls']);
    final attempt = data['activeAttemptId'] ?? controls['active_attempt_id'];
    final turn = controls['turn_id'];
    bool mismatch(Json frame) {
      final a = frame['attemptId'] ?? frame['attempt_id'];
      final t = frame['turnId'] ?? frame['turn_id'];
      return a != null && a != attempt || t != null && t != turn;
    }

    if (mismatch(live) ||
        objects(data['drafts']).any(mismatch) ||
        objects(data['liveTools']).any(mismatch)) {
      data = {
        ...data,
        'live': const <String, dynamic>{},
        'drafts': const [],
        'liveTools': const [],
      };
    }
    var hidden = _hidden;
    void deny(String field, String id) {
      if (id.isEmpty || hidden.contains((field, id))) return;
      if (identical(hidden, _hidden)) hidden = {...hidden};
      hidden.add((field, id));
    }

    void observeTool(Json row, [Json? owner]) {
      // Read-only snapshots mask every tool, including ones that have
      // never been withdrawn from an authorized continuation.
      if (readOnly) return;
      if (_hiddenInput(row)) deny('arguments', toolId(row, owner));
      if (_hiddenOutput(row)) deny('output', toolId(row, owner));
    }

    String messageId(Json row) => transcriptId(row, string(row['messageId']));

    void observeBlock(Json block, [Json? owner]) {
      if (_thought(block) && _hiddenThought(block, owner)) {
        deny('summary', blockId(block, owner));
        if (owner != null) deny('aggregate', messageId(owner));
      } else if (_tool(block)) {
        observeTool(block, owner);
      }
    }

    // Collect denials first. A later record can invalidate an earlier
    // page, and a committed block can supersede a still-running preview.
    if (!reuseRows) {
      for (final row in objects(data['rows'])) {
        if (_tool(row)) observeTool(row);
        if (row['kind'] == 'assistant') {
          if (_hiddenThought(row) || _denied(row['reasoningState'])) {
            deny('aggregate', messageId(row));
          }
          for (final block in objects(row['blocks'])) {
            observeBlock(block, row);
          }
        }
      }
    }
    objects(data['drafts']).forEach(observeBlock);
    objects(data['liveTools']).forEach(observeTool);

    Json tool(Json row, [Json? owner]) {
      final id = toolId(row, owner);
      final input =
          readOnly || _hiddenInput(row) || hidden.contains(('arguments', id));
      final output =
          readOnly || _hiddenOutput(row) || hidden.contains(('output', id));
      const fields = ['output', 'details', 'error', 'exitCode'];
      final dropInput = input || row['argumentsState'] == 'not_recorded';
      final dropOutput = output || row['availability'] == 'not_recorded';
      final cleanInput = !dropInput || !row.containsKey('arguments');
      final cleanOutput = !dropOutput || !fields.any(row.containsKey);
      if (cleanInput &&
          cleanOutput &&
          (!input || row['argumentsState'] == 'restricted') &&
          (!output ||
              row['availability'] == 'restricted' && row['restricted'] == true))
        return row;
      final next = {...row};
      if (dropInput) next.remove('arguments');
      if (input) next['argumentsState'] = 'restricted';
      if (dropOutput) {
        for (final field in fields) {
          next.remove(field);
        }
      }
      if (output) {
        next['availability'] = 'restricted';
        next['restricted'] = true;
      }
      return next;
    }

    Json block(Json row, [Json? owner]) {
      if (_tool(row)) return tool(row, owner);
      if (!_thought(row)) return row;
      if (_hiddenThought(row, owner) ||
          hidden.contains(('summary', blockId(row, owner)))) {
        if (owner != null) deny('aggregate', messageId(owner));
        if (row['availability'] == 'restricted' && !row.containsKey('text'))
          return row;
        return {...row, 'availability': 'restricted'}..remove('text');
      }
      if (row['availability'] == 'not_recorded' && row.containsKey('text')) {
        return {...row}..remove('text');
      }
      return row;
    }

    Json history(Json row) {
      if (_tool(row)) return tool(row);
      if (readOnly && row['eventKey'] == 'command') {
        if (object(row['value'])['restricted'] == true &&
            object(row['value']).length == 1)
          return row;
        return {
          ...row,
          'value': const {'restricted': true},
        };
      }
      if (row['kind'] != 'assistant') return row;
      final blocks = _filter(row['blocks'], (b) => block(b, row));
      final restricted =
          _hiddenThought(row) ||
          _denied(row['reasoningState']) ||
          hidden.contains(('aggregate', messageId(row))) ||
          row.containsKey('reasoning') && row['reasoningState'] == null;
      if (identical(blocks, row['blocks']) &&
          !(row.containsKey('reasoning') &&
              (restricted || row['reasoningState'] == 'not_recorded')))
        return row;
      // An aggregate may contain text from a withdrawn child block.
      return {
        ...row,
        if (blocks != null) 'blocks': blocks,
        if (restricted) 'reasoningState': 'restricted',
      }..remove('reasoning');
    }

    final rows = reuseRows && identical(hidden, _hidden)
        ? data['rows']
        : _filter(data['rows'], history);
    final drafts = _filter(data['drafts'], block);
    final tools = _filter(data['liveTools'], tool);
    final result =
        !readOnly &&
            identical(rows, data['rows']) &&
            identical(drafts, data['drafts']) &&
            identical(tools, data['liveTools'])
        ? data
        : <String, dynamic>{
            ...data,
            if (rows != null) 'rows': rows,
            if (drafts != null) 'drafts': drafts,
            if (tools != null) 'liveTools': tools,
            if (readOnly) ...{
              'pending': const [],
              'commands': const [],
              'queue': const [],
            },
          };
    return (
      result,
      identical(hidden, _hidden) ? this : TranscriptRestrictions._(hidden),
    );
  }
}
