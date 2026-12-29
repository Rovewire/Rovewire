import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';
import 'files.dart';

class _Directory {
  _Directory(this.path);
  final String path;
  final children = <String, DirectoryEntry>{};
  final cursors = <String>{};
  bool loaded = false, opened = false, loading = false, partial = false;

  // Preserve completed pages but give the resumed read a new identity.
  _Directory interrupted() => _Directory(path)
    ..children.addAll(children)
    ..cursors.addAll(cursors)
    ..opened = opened
    ..partial = partial
    ..next = next;
  String next = '';
  Object? failure;
}

enum TreeHint { loading, retry, more, partial, empty }

class TreeLine {
  TreeLine(this.entry, this.depth, this.parent, this.expanded)
    : hint = null,
      error = null,
      _folder = null;
  TreeLine.notice(_Directory folder, this.depth, this.parent, this.hint)
    : _folder = folder,
      entry = null,
      error = folder.failure,
      expanded = false;
  final int depth, parent;
  final bool expanded;
  final DirectoryEntry? entry;
  final TreeHint? hint;
  final Object? error;
  final _Directory? _folder;
  bool get actionable =>
      entry != null || hint == TreeHint.retry || hint == TreeHint.more;
}

/// A filter has its own root and pending reads. Clearing it restores the
/// previously expanded tree without moving search hits into its directories.
class TreeModel {
  TreeModel(this.read, this.changed, this.failed);
  final Future<Json> Function(Json) read;
  final void Function() changed;
  final void Function(Object) failed;
  Map<String, _Directory> _folders = {'': _Directory('')};
  Map<String, _Directory>? _saved;
  List<TreeLine> lines = const [];
  String query = '';
  String? invalid;
  bool _disposed = false, _paused = false;
  bool get loading => _folders['']!.loading;
  void dispose() {
    _disposed = true;
    _folders.clear();
    _saved = null;
    lines = const [];
  }

  bool _active(_Directory folder) =>
      !_disposed && !_paused && _folders[folder.path] == folder;

  void _publish() {
    if (_disposed) return;
    final rows = <TreeLine>[];
    final nested = <String>{};
    void collect(_Directory dir) {
      for (final child in dir.children.values) {
        if (!nested.add(child.path)) continue;
        final folder = _folders[child.path];
        if (folder != null && folder.opened) collect(folder);
      }
    }

    if (query.isNotEmpty) {
      for (final hit in _folders['']!.children.values) {
        final folder = _folders[hit.path];
        if (folder != null && folder.opened) collect(folder);
      }
    }
    void append(_Directory dir, int level, int parent) {
      for (final item in dir.children.values) {
        if (level == 0 && nested.contains(item.path)) continue;
        final folder = item.directory ? _folders[item.path] : null;
        final expanded = folder?.opened == true;
        rows.add(TreeLine(item, level, parent, expanded));
        if (expanded) append(folder!, level + 1, rows.length - 1);
      }
      final hint = dir.loading
          ? TreeHint.loading
          : dir.failure != null
          ? TreeHint.retry
          : dir.next.isNotEmpty
          ? TreeHint.more
          : dir.partial
          ? TreeHint.partial
          : dir.children.isEmpty
          ? TreeHint.empty
          : null;
      if (hint != null) rows.add(TreeLine.notice(dir, level, parent, hint));
    }

    append(_folders['']!, 0, -1);
    lines = rows;
    changed();
  }

  Future<void> load() => _load(_folders['']!);

  Future<void> _load(_Directory dir) async {
    if (!_active(dir) || dir.loading || invalid != null) return;
    dir.loading = true;
    dir.failure = null;
    _publish();
    final search = dir.path.isEmpty && query.isNotEmpty;
    final cursor = dir.next;
    try {
      final raw = await read(
        search
            ? {'action': 'search', 'query': query}
            : {
                'action': 'list',
                'path': dir.path,
                if (cursor.isNotEmpty) 'cursor': cursor,
              },
      );
      if (!_active(dir)) return;
      final page = DirectoryPage.decode(raw, parent: dir.path, search: search);
      if (cursor.isEmpty) {
        dir.children.clear();
        dir.cursors.clear();
        dir.partial = false;
      }
      for (final item in page.entries) {
        dir.children.putIfAbsent(item.path, () => item);
      }
      dir.loaded = true;
      dir.next = page.next.isNotEmpty && dir.cursors.add(page.next)
          ? page.next
          : '';
      dir.partial = dir.partial || page.partial || page.next != dir.next;
    } catch (error) {
      if (!_active(dir)) return;
      failed(error);
      if (!_active(dir)) return;
      if (error is ClientFailure &&
          error.code == 'stale_cursor' &&
          cursor.isNotEmpty) {
        dir.loading = false;
        dir.next = '';
        dir.children.clear();
        _folders.removeWhere(
          (path, _) =>
              path != dir.path &&
              (dir.path.isEmpty || path.startsWith('${dir.path}/')),
        );
        return _load(dir);
      }
      if (error is ClientFailure && error.code == 'not_found') {
        dir.children.clear();
        dir.next = '';
      }
      // Do not retain transport exceptions or their potentially sensitive details.
      dir.failure = ClientFailure(
        error is ClientFailure ? error.code : 'invalid_response',
      );
    }
    dir.loading = false;
    _publish();
  }

  Future<void> activate(TreeLine row) async {
    if (_disposed || !lines.contains(row)) return;
    final entry = row.entry;
    if (entry?.directory == true) {
      final folder = _folders.putIfAbsent(
        entry!.path,
        () => _Directory(entry.path),
      );
      folder.opened = !folder.opened;
      if (folder.opened && !folder.loaded && !folder.loading)
        return _load(folder);
      _publish();
    } else if (row.actionable && row._folder != null) {
      return _load(row._folder);
    }
  }

  Map<String, _Directory> _pauseReads() => {
    for (final dir in _folders.values)
      dir.path: dir.loading ? dir.interrupted() : dir,
  };

  void pause() {
    _paused = true;
    _folders = _pauseReads();
  }

  void resume() {
    if (_disposed) return;
    _paused = false;
    if (invalid != null) return;
    _publish();
    for (final dir in _folders.values.toList()) {
      if (!dir.loaded &&
          dir.failure == null &&
          (dir.opened || dir.path.isEmpty))
        _load(dir);
    }
  }

  void filter(String text) {
    if (_disposed || text == query) return;
    if (query.isEmpty) {
      // Invalidate outstanding reads. They must not become current again
      // if a filter is entered and cleared before the response arrives.
      _saved = _pauseReads();
    }
    query = text;
    invalid = queryError(text);
    if (query.isEmpty) {
      _folders = _saved!;
      _saved = null;
      resume();
    } else {
      _folders = {'': _Directory('')};
      lines = const [];
      changed();
    }
  }

  Future<void> refresh() async {
    if (_disposed || loading || invalid != null) return;
    final expanded = lines
        .where((row) => row.expanded)
        .map((row) => row.entry!.path)
        .toSet();
    final fresh = _Directory('');
    _folders = {'': fresh};
    await _load(fresh);
    // Only revisit visible, previously expanded paths. No speculative paging.
    for (final path in expanded) {
      if (!_active(fresh)) return;
      final row = lines
          .where((r) => r.entry?.path == path && r.entry?.directory == true)
          .firstOrNull;
      if (row != null && !row.expanded) await activate(row);
    }
  }
}
