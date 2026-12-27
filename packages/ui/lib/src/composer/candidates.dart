import '../core/json.dart';

enum CandidateKind {
  command('Agent 命令'),
  local('工作台命令'),
  file('工作区文件'),
  session('工作区会话');

  const CandidateKind(this.title);
  final String title;
}

class Candidate {
  const Candidate(
    this.kind,
    this.id,
    this.label,
    this.description, {
    this.contextAction = false,
  });
  final CandidateKind kind;
  final String id, label, description;
  final bool contextAction;
}

class Completion {
  const Completion._(this.text, this.start, this.end, this.query, this.command);
  final String text, query;
  final int start, end;
  final bool command;

  static Completion? match(String text, int cursor) {
    if (cursor < 1 || cursor > text.length) return null;
    final before = text.substring(0, cursor);
    if (RegExp(r'^/\S*$').hasMatch(before) &&
        RegExp(r'^/\S*\s*$').hasMatch(text)) {
      return Completion._(
        text,
        0,
        cursor,
        before.substring(1).toLowerCase(),
        true,
      );
    }
    final at = RegExp(r'(?:^|\s)@(\S*)$').firstMatch(before);
    if (at == null) return null;
    final query = at[1]!;
    return Completion._(text, cursor - query.length - 1, cursor, query, false);
  }

  ({String text, int cursor}) insert(Candidate item) {
    final before = text.substring(0, start);
    final prefix = command
        ? '/'
        : item.kind == CandidateKind.session && before.trim().isEmpty
        ? ''
        : '@';
    final result = '$before$prefix${item.id} ';
    return (
      text: command ? result : result + text.substring(end),
      cursor: result.length,
    );
  }
}

List<Candidate> readCandidates(CandidateKind kind, Json response) {
  if (response['supported'] != true) return const [];
  final seen = <String>{};
  final result = <Candidate>[];
  for (final item in objects(response['candidates'])) {
    final id = string(item['id']);
    if (id.trim().isEmpty || !seen.add(id)) continue;
    final command = kind == CandidateKind.command;
    if (command && RegExp(r'\s').hasMatch(id)) continue;
    final label = string(item['label']);
    result.add(
      Candidate(
        kind,
        id,
        (command ? '/' : '@') + (label.isEmpty ? id : label),
        command ? string(item['description'], 'Agent 命令') : kind.title,
      ),
    );
  }
  return result;
}

typedef CandidateLookup = Future<Json> Function(String op, Json payload);

/// Individual providers may fail independently. Bind results to the complete
/// editing value in the editor before making them selectable.
Future<({List<Candidate> items, String note})> lookupCandidates(
  Completion trigger,
  Set<CandidateKind> kinds,
  Map<String, String> local,
  CandidateLookup lookup, {
  bool canCompact = false,
}) async {
  final wanted = kinds.where(
    (kind) => (kind == CandidateKind.command) == trigger.command,
  );
  var note = '';
  final groups = await Future.wait(
    wanted.map((kind) async {
      try {
        return readCandidates(
          kind,
          await lookup('candidates', {
            'kind': kind.name,
            'query': trigger.query,
          }),
        );
      } catch (_) {
        note = '部分候选暂时不可用。';
        return <Candidate>[];
      }
    }),
  );
  final remote = groups.expand((items) => items).toList();
  final items = [
    ...remote,
    if (trigger.command &&
        canCompact &&
        note.isEmpty &&
        'compact'.startsWith(trigger.query) &&
        !remote.any((item) => item.id == 'compact'))
      const Candidate(
        CandidateKind.command,
        'compact',
        '/compact',
        '压缩上下文，可附上需要保留的内容',
        contextAction: true,
      ),
    if (trigger.command)
      for (final entry in local.entries)
        if (entry.key.contains(trigger.query))
          Candidate(
            CandidateKind.local,
            entry.key,
            '/${entry.key}',
            entry.value,
          ),
  ];
  if (items.isEmpty && note.isEmpty) {
    note = trigger.command ? '未找到匹配的命令。' : '未找到匹配项。';
  }
  return (items: items, note: note);
}
