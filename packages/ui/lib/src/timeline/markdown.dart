import 'dart:collection';
import 'dart:math' as math;

import 'package:markdown/markdown.dart' as md;

/// A reading block is also the unit of lazy layout and search. Code and
/// tables are partitioned before the widget tree is created.
class ReadingBlock {
  ReadingBlock(
    this.kind,
    this.text, {
    this.level = 0,
    this.marker = '',
    this.indent = 0,
    this.quote = 0,
    this.language = '',
    this.first = true,
    this.last = true,
    this.source,
    this.rows = const [],
    this.inlineNodes,
    this.closed = true,
  });
  final String kind, text, marker, language;
  final int level, quote, indent;
  final bool first, last, closed;
  final String? source;
  final List<List<String>> rows;
  // Only long, formatted paragraphs need a pre-parsed slice. Short ones
  // are parsed lazily, when the viewport actually reaches them.
  final List<md.Node>? inlineNodes;

  double gap(ReadingBlock? prior) {
    if (prior == null || !first) return 0;
    if (kind == 'item' && prior.kind == 'item') return 3;
    if (kind == 'heading') return 16;
    if (kind == 'hr' || prior.kind == 'hr') return 14;
    if (prior.kind == 'heading') return 8;
    if (prior.kind == 'code' || prior.kind == 'table') return 12;
    return 10;
  }
}

/// A per-pane LRU. A growing stream replaces its previous entry. Neither
/// the rendered text spans nor a global history of source strings is kept.
class MarkdownCache {
  MarkdownCache({this.maxEntries = 48, this.maxCharacters = 768 * 1024});
  final int maxEntries, maxCharacters;
  final _entries = LinkedHashMap<String, ReadingDocument>();
  int characters = 0;
  int get length => _entries.length;
  void clear() {
    _entries.clear();
    characters = 0;
  }

  ReadingDocument read(String id, String text) {
    final old = _entries.remove(id);
    if (old != null) characters -= old.raw.length;
    final doc = old?.raw == text
        ? old!
        : ReadingDocument.parse(text, previous: old);
    if (text.length <= maxCharacters && maxEntries > 0) {
      while (_entries.length >= maxEntries ||
          characters + text.length > maxCharacters) {
        characters -= _entries.remove(_entries.keys.first)!.raw.length;
      }
      _entries[id] = doc;
      characters += text.length;
    }
    return doc;
  }
}

final _heading = RegExp(r'^(#{1,6})\s+(.+)$');
final _fence = RegExp(r'^(`{3,}|~{3,})(.*)$');
final _list = RegExp(r'^(\s*)([-*+]|\d{1,9}\.)\s+(.+)$');
final _rule = RegExp(r'^(?:-{3,}|\*{3,}|_{3,})$');
final _definition = RegExp(r'^\s{0,3}\[[^\]\n]+\]:\s+\S+');
final _separator = RegExp(r'^:?-{3,}:?$');
final _token = RegExp(r'[\[`*_~<\\&@/]|https?://', caseSensitive: false);

class ReadingDocument {
  ReadingDocument._(
    this.raw,
    this.blocks,
    this._markdown,
    this._restart,
    this._count,
  );
  final String raw;
  final List<ReadingBlock> blocks;
  final md.Document _markdown;
  final int _restart, _count;

  factory ReadingDocument.parse(String raw, {ReadingDocument? previous}) {
    final parser = _BlockParser();
    var start = 0;
    // Resume only on blank lines outside structural blocks. Reference
    // definitions can change the interpretation of an earlier paragraph.
    if (previous != null &&
        previous._restart > 0 &&
        !raw.contains('\r') &&
        raw.startsWith(previous.raw) &&
        !raw.contains(']:')) {
      start = previous._restart;
      parser.blocks.addAll(previous.blocks.take(previous._count));
      parser.restart = start;
      parser.count = previous._count;
    }
    final tail = raw
        .substring(start)
        .replaceAll('\r\n', '\n')
        .replaceAll('\r', '\n');
    parser.parse(tail.split('\n'), start);
    final blocks = <ReadingBlock>[];
    var count = 0;
    for (final (index, block) in parser.blocks.indexed) {
      if (block.kind == 'text' &&
          block.text.length > 1536 &&
          block.inlineNodes == null &&
          _token.hasMatch(block.text)) {
        final inline = parser.markdown.parseInline(block.text);
        var first = true;
        for (final nodes in _inlineRuns(inline)) {
          blocks.add(
            ReadingBlock(
              'text',
              nodes.map((n) => n.textContent).join(),
              quote: block.quote,
              first: first,
              inlineNodes: nodes,
            ),
          );
          first = false;
        }
      } else {
        blocks.add(block);
      }
      if (index + 1 == parser.count) count = blocks.length;
    }
    return ReadingDocument._(
      raw,
      List.unmodifiable(blocks),
      parser.markdown,
      parser.restart,
      count,
    );
  }

  static bool isPlain(String text) => !_token.hasMatch(text);

  List<md.Node> inline(String text) {
    if (isPlain(text)) return [md.Text(text)];
    return _markdown.parseInline(text);
  }
}

/// Keep parsed links intact and carry the style of an open delimiter across
/// lazy rows. Splitting raw Markdown first would lose the closing delimiter.
Iterable<List<md.Node>> _inlineRuns(
  List<md.Node> nodes, [
  int depth = 0,
]) sync* {
  const width = 1536;
  var group = <md.Node>[];
  var size = 0;
  for (final node in nodes) {
    final text = node.textContent;
    if (text.length <= width ||
        node is md.Element && (node.tag == 'a' || node.tag == 'img')) {
      if (group.isNotEmpty && size + text.length > width) {
        yield group;
        group = [];
        size = 0;
      }
      group.add(node);
      size += text.length;
      continue;
    }
    if (group.isNotEmpty) {
      yield group;
      group = [];
      size = 0;
    }
    if (node is md.Element && node.children != null && depth < 16) {
      for (final part in _inlineRuns(node.children!, depth + 1)) {
        yield [md.Element(node.tag, part)..attributes.addAll(node.attributes)];
      }
    } else {
      for (final part in textRuns(text)) {
        yield [md.Text(part)];
      }
    }
  }
  if (group.isNotEmpty) yield group;
}

/// Avoid splitting a surrogate pair or combining sequence at a layout seam.
/// Prefer sentence boundaries and keep the trailing, changing run separate.
Iterable<String> textRuns(String text, {int width = 1536}) sync* {
  var from = 0;
  while (text.length - from > width) {
    var end = from + width;
    for (var p = end - 1; p >= from + width ~/ 2; p--) {
      if ('。！？\n.!? '.contains(text[p])) {
        end = p + 1;
        break;
      }
    }
    while (end < text.length &&
        (text.codeUnitAt(end) & 0xfc00 == 0xdc00 ||
            text.codeUnitAt(end) == 0x200d ||
            text.codeUnitAt(end - 1) == 0x200d ||
            text.codeUnitAt(end) == 0xfe0f ||
            text.codeUnitAt(end) >= 0x300 && text.codeUnitAt(end) <= 0x36f)) {
      end++;
    }
    yield text.substring(from, end);
    from = end;
  }
  if (from < text.length) yield text.substring(from);
}

class _BlockParser {
  final blocks = <ReadingBlock>[];
  final markdown = md.Document(
    encodeHtml: false,
    inlineSyntaxes: [md.StrikethroughSyntax()],
  );
  int restart = 0, count = 0;

  void parse(List<String> lines, int offset, [int quote = 0]) {
    if (quote >= 16) {
      _prose(lines.join('\n'), quote);
      return;
    }
    int i = 0, measured = 0;
    while (i < lines.length) {
      final line = lines[i], trim = line.trim();
      if (trim.isEmpty) {
        // A trailing empty line may be a partially received next line.
        if (quote == 0 && i + 1 < lines.length) {
          while (measured <= i) {
            offset += lines[measured++].length + 1;
          }
          restart = offset;
          count = blocks.length;
        }
        i++;
        continue;
      }
      final fence = _fence.firstMatch(trim);
      if (fence != null &&
          !(fence[1]!.startsWith('`') && fence[2]!.contains('`'))) {
        final opener = fence[1]!;
        final language = fence[2]!.trim().split(RegExp(r'\s+')).first;
        final begin = ++i;
        while (i < lines.length) {
          final close = lines[i].trim();
          if (close.length >= opener.length &&
              close.startsWith(opener) &&
              close.replaceAll(opener[0], '').isEmpty)
            break;
          i++;
        }
        _code(lines.sublist(begin, i), language, quote, i < lines.length);
        if (i < lines.length) i++;
        continue;
      }
      if (_definition.hasMatch(line) && markdown.parseLines([line]).isEmpty) {
        i++;
        continue;
      }
      final head = _heading.firstMatch(trim);
      if (head != null) {
        blocks.add(
          ReadingBlock(
            'heading',
            head[2]!.replaceFirst(RegExp(r'\s+#+$'), ''),
            level: head[1]!.length,
            quote: quote,
          ),
        );
        i++;
      } else if (_rule.hasMatch(trim)) {
        blocks.add(ReadingBlock('hr', '', quote: quote));
        i++;
      } else if (trim.startsWith('>')) {
        final inner = <String>[];
        while (i < lines.length && lines[i].trimLeft().startsWith('>')) {
          inner.add(lines[i++].trimLeft().replaceFirst(RegExp(r'^> ?'), ''));
        }
        parse(inner, 0, quote + 1);
      } else if (_table(lines, i) != null) {
        final start = i, header = _table(lines, i)!;
        final rows = [header];
        i += 2;
        var plain = header.length > 12000;
        while (i < lines.length &&
            lines[i].trim().isNotEmpty &&
            lines[i].contains('|')) {
          if (!plain) {
            final cells = _cells(lines[i]);
            plain =
                cells.length > header.length ||
                (rows.length + 1) * header.length > 12000;
            if (!plain) rows.add(cells);
          }
          i++;
        }
        if (plain) {
          _code(lines.sublist(start, i), 'markdown', quote, true);
        } else {
          for (int n = 0; n < rows.length; n += 18) {
            final chunk = rows.sublist(n, math.min(n + 18, rows.length));
            blocks.add(
              ReadingBlock(
                'table',
                chunk.map((r) => r.join('\t')).join('\n'),
                quote: quote,
                rows: chunk,
                level: header.length,
                first: n == 0,
                last: n + 18 >= rows.length,
              ),
            );
          }
        }
      } else if (_list.hasMatch(line)) {
        final match = _list.firstMatch(line)!;
        final marker = match[2]!, body = StringBuffer(match[3]!);
        i++;
        while (i < lines.length &&
            lines[i].startsWith('  ') &&
            lines[i].trim().isNotEmpty &&
            !_list.hasMatch(lines[i]) &&
            !_fence.hasMatch(lines[i].trim())) {
          body.write('\n${lines[i++].trim()}');
        }
        blocks.add(
          ReadingBlock(
            'item',
            body.toString(),
            quote: quote,
            indent: math.min(6, match[1]!.length ~/ 2),
            marker: marker.endsWith('.') ? marker : '•',
          ),
        );
      } else {
        final begin = i++;
        while (i < lines.length) {
          final t = lines[i].trim();
          if (t.isEmpty ||
              t.startsWith('>') ||
              _rule.hasMatch(t) ||
              _heading.hasMatch(t) ||
              _list.hasMatch(lines[i]) ||
              _fence.hasMatch(t) ||
              _table(lines, i) != null ||
              _definition.hasMatch(lines[i]))
            break;
          i++;
        }
        _prose(lines.sublist(begin, i).join('\n'), quote);
      }
    }
  }

  void _prose(String source, int quote) {
    // Parse long rich paragraphs before splitting. Delimiters and references
    // can span a run boundary, so the layout layer slices the resulting runs.
    var first = true;
    final runs = _token.hasMatch(source) ? [source] : textRuns(source);
    for (final run in runs) {
      blocks.add(ReadingBlock('text', run, quote: quote, first: first));
      first = false;
    }
  }

  void _code(List<String> lines, String language, int quote, bool closed) {
    final source = lines.join('\n');
    const chunk = 32;
    for (int i = 0; i < math.max(1, lines.length); i += chunk) {
      final last = i + chunk >= lines.length;
      blocks.add(
        ReadingBlock(
          'code',
          i == 0 && last
              ? source
              : lines.sublist(i, math.min(i + chunk, lines.length)).join('\n'),
          first: i == 0,
          last: last,
          language: language,
          quote: quote,
          closed: closed,
          source: i == 0 ? source : null,
        ),
      );
    }
  }
}

/// A malformed or wider row must not silently discard a shell pipeline.
List<String>? _table(List<String> lines, int index) {
  if (index + 1 >= lines.length ||
      !lines[index].contains('|') ||
      !lines[index + 1].contains('|'))
    return null;
  final divider = lines[index + 1].trim();
  if (!divider.contains('---')) return null;
  final labels = _cells(lines[index]);
  final rules = _cells(divider);
  if (labels.isEmpty ||
      labels.length != rules.length ||
      !rules.every(_separator.hasMatch))
    return null;
  if (labels.length == 1 && !lines[index].trim().startsWith('|')) return null;
  return labels;
}

List<String> _cells(String line) {
  final cells = <String>[], part = StringBuffer();
  final text = line.trim();
  var code = false;
  for (int i = text.startsWith('|') ? 1 : 0; i < text.length; i++) {
    final c = text[i];
    if (c == '\\' && i + 1 < text.length && text[i + 1] == '|' && !code) {
      part.write('|');
      i++;
    } else if (c == '|' && !code) {
      cells.add(part.toString().trim());
      part.clear();
    } else {
      if (c == '`') code = !code;
      part.write(c);
    }
  }
  if (part.isNotEmpty || !text.endsWith('|')) cells.add(part.toString().trim());
  return cells;
}

final _unsafe = RegExp(r'[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]');
bool httpLink(String url) {
  if (_unsafe.hasMatch(url) || url.contains(RegExp(r'[\s\\]'))) return false;
  final uri = Uri.tryParse(url);
  return uri != null &&
      (uri.scheme == 'http' || uri.scheme == 'https') &&
      uri.host.isNotEmpty &&
      uri.userInfo.isEmpty;
}

class FileReference {
  FileReference(this.path, this.caption);
  final String path, caption;
  static final _escaped = RegExp(r'(?:%[0-9a-fA-F]{2})+|%');
  static FileReference? parse(String value, [String label = '']) {
    var path = value.trim().replaceFirst(
      RegExp(r'^file://', caseSensitive: false),
      '',
    );
    try {
      // A native path may mix literal Unicode with UTF-8 percent escapes.
      // Decode only escaped runs, once, including rejection of stray '%'.
      if (path.contains('%')) {
        path = path.replaceAllMapped(
          _escaped,
          (part) => Uri.decodeComponent(part[0]!),
        );
      }
    } on FormatException {
      return null;
    } on ArgumentError {
      return null;
    }
    if (_unsafe.hasMatch(path)) return null;
    if (RegExp(r'^[a-zA-Z][\w+.-]*:').hasMatch(path) &&
        !RegExp(r'^[a-zA-Z]:[/\\]').hasMatch(path))
      return null;
    final match = RegExp(
      r'(?:#L|:)(\d+)(?::\d+)?(?:-L?(\d+))?$',
      caseSensitive: false,
    ).firstMatch(path);
    var line = '';
    if (match != null) {
      line = ':${match[1]}${match[2] != null ? '-${match[2]}' : ''}';
      path = path.substring(0, match.start);
    }
    path = path.replaceAll('\\', '/').replaceFirst(RegExp(r'/+$'), '');
    final name = path.split('/').last;
    if (name.isEmpty) return null;
    final short =
        label.isNotEmpty &&
            !label.contains(RegExp(r'[/\\]')) &&
            !label.startsWith('rovewire-ref:')
        ? label.replaceFirst(RegExp(r':\d+(?:-\d+)?$'), '')
        : name;
    return FileReference(path, '$short$line');
  }
}

/// Recognized only in text nodes, never in code or link destinations.
final inlineTargets = RegExp(
  r'\[rovewire-ref:([^\]\n]+)\]|(?:^|(?<=[\s(（【「:,]))(?:@((?:[\w.-]+/)+[\w.-]+\.[a-z0-9]{1,10}(?::\d+(?:-\d+)?)?)|(/(?:home|Users|mnt|workspace|opt|etc|var|tmp)/[^\s`"()<>]+\.[a-z0-9]{1,10}(?::\d+(?::\d+)?(?:-\d+)?)?)|(https?://[^\s<>()]+))',
  caseSensitive: false,
);
