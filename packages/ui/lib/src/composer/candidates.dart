import '../core/json.dart';

enum CandidateKind {
  command('Agent 命令'),
  file('工作区文件'),
  session('工作区会话');

  const CandidateKind(this.title);
  final String title;
}

class Candidate {
  const Candidate(this.kind, this.id, this.label, this.description);
  final CandidateKind kind;
  final String id, label, description;
  String get commandName => label.substring(1);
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
    final result = '$before$prefix${command ? item.commandName : item.id} ';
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
    if (item['kind'] != null && item['kind'] != kind.name) continue;
    final id = string(item['id']);
    if (id.trim().isEmpty || !seen.add(id)) continue;
    final label = string(item['label']).trim();
    if (kind == CandidateKind.command) {
      // Some providers publish an ID beginning with '/'. Keep the wire ID
      // intact, but use a single prefix in the editor and the menu.
      final name = id.startsWith('/') ? id.substring(1) : id;
      if (name.isEmpty || name != name.trim() || _invalidCommand.hasMatch(name))
        continue;
      final description = string(item['description']).trim();
      result.add(
        Candidate(
          kind,
          id,
          '/$name',
          [
            if (label.isNotEmpty && label != name && label != '/$name') label,
            if (description.isNotEmpty && description != label) description,
          ].join(' · '),
        ),
      );
    } else {
      result.add(
        Candidate(kind, id, '@${label.isEmpty ? id : label}', kind.title),
      );
    }
  }
  return result;
}

final _invalidCommand = RegExp(
  r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]',
);

typedef CandidateLookup = Future<Json> Function(String op, Json payload);
typedef CandidateResult = ({List<Candidate> items, String note});

/// A lookup lives only while this binding's slash picker is open. Complete
/// the native directory before offering commands. A stalled or invalid cursor
/// must never turn a partial list into an apparently authoritative result.
Future<List<Candidate>> loadCommands(
  CandidateLookup lookup, {
  required bool Function() current,
}) async {
  final commands = <String, Candidate>{};
  final pages = <String>{};
  String? page;
  do {
    final response = await lookup('candidates', {
      'kind': 'command',
      'query': '',
      if (page != null) 'page': page,
    });
    if (!current()) return const [];
    if (response['supported'] != true || response['candidates'] is! List) {
      throw const FormatException('Unpublished command directory');
    }
    for (final command in readCandidates(CandidateKind.command, response)) {
      commands.putIfAbsent(command.id, () => command);
    }
    if (response['hasMore'] != true) break;
    page = string(response['next']);
    if (page.isEmpty ||
        !pages.add(page) ||
        (response['candidates'] as List).isEmpty) {
      throw const FormatException('Invalid command cursor');
    }
  } while (current());
  return commands.values.toList(growable: false);
}

CandidateResult filterCommands(List<Candidate> entries, String query) {
  if (entries.isEmpty) return (items: const [], note: '当前 Agent 暂无可用命令。');
  if (query.isEmpty) return (items: entries, note: '');
  final direct = <Candidate>[], rest = <Candidate>[];
  for (final item in entries) {
    final name = item.commandName.toLowerCase();
    if (name.startsWith(query)) {
      direct.add(item);
    } else if (name.contains(query) ||
        item.description.toLowerCase().contains(query)) {
      rest.add(item);
    }
  }
  direct.addAll(rest);
  return (items: direct, note: direct.isEmpty ? '未找到匹配的命令。' : '');
}

/// Resolve the longest published name. Unrecognized text stays in the draft.
Candidate? resolveCommand(String text, List<Candidate> commands) {
  final value = text.trim();
  Candidate? match;
  for (final item in commands) {
    final token = item.label;
    if (match != null && match.label.length >= token.length) continue;
    if (value == token || value.startsWith('$token ')) match = item;
  }
  return match;
}

/// File and session discovery are independent and filter on the host.
Future<CandidateResult> lookupReferences(
  Completion trigger,
  Set<CandidateKind> kinds,
  CandidateLookup lookup,
) async {
  var note = '';
  final groups = await Future.wait(
    kinds.where((k) => k != CandidateKind.command).map((kind) async {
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
  final items = groups.expand((items) => items).toList();
  if (items.isEmpty && note.isEmpty) note = '未找到匹配项。';
  return (items: items, note: note);
}
