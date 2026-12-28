import 'dart:convert';

import 'package:crypto/crypto.dart';

import '../core/json.dart';
import 'catalog_data.dart';

enum CatalogGrouping {
  workspace('workspace', '工作区 → 会话'),
  workspaceAgent('workspace-agent', '工作区 → Agent → 会话'),
  agentWorkspace('agent-workspace', 'Agent → 工作区 → 会话');

  const CatalogGrouping(this.id, this.label);
  final String id, label;

  static CatalogGrouping parse(Object? id) =>
      values.where((mode) => mode.id == id).firstOrNull ?? workspace;
}

enum CatalogFilter {
  all('全部会话'),
  awaiting('待处理'),
  running('运行中');

  const CatalogFilter(this.label);
  final String label;
}

enum CatalogDevice {
  all,
  local,
  peer;

  bool accepts(CatalogAgent agent) =>
      this == all || agent.remote == (this == peer);
  String label(CatalogData data) => switch (this) {
    all => '全部设备',
    local => '本机',
    peer => data.peerName,
  };
}

/// Only layout hints cross the persistence boundary. Session IDs, host
/// references, paths, queries and pagination cursors stay out of preferences.
class CatalogPreferences {
  CatalogPreferences.fromJson(Json raw) {
    recent = raw['view'] == 'recent';
    grouping = CatalogGrouping.parse(raw['grouping']);
    final valid = RegExp(r'^[a-f0-9]{24}$');
    folds.addAll(strings(raw['folds']).where(valid.hasMatch));
    for (final name in ['recent', ...CatalogGrouping.values.map((v) => v.id)]) {
      final position = object(raw['positions'])[name];
      if (position is num &&
          position.isFinite &&
          position >= 0 &&
          position < 10000000) {
        positions[name] = position.toDouble();
      }
    }
  }
  late bool recent;
  late CatalogGrouping grouping;
  final folds = <String>{};
  final positions = <String, double>{};
  String get layout => recent ? 'recent' : grouping.id;

  Json toJson(int depth) => {
    'view': recent ? 'recent' : 'workspace',
    'grouping': grouping.id,
    'folds': folds.toList(),
    'positions': {...positions},
    'depth': depth,
  };
}

class CatalogGroup {
  CatalogGroup._(
    this.name,
    this.directory,
    this.agent,
    this.isAgent,
    this.sessions,
    this.depth,
    CatalogGrouping mode,
  ) : id = sha256
          .convert(
            utf8.encode(
              identity([
                mode.id,
                directory?.key ?? '',
                agent?.host ?? '',
                depth.toString(),
              ]),
            ),
          )
          .toString()
          .substring(0, 24);
  final String id, name;
  final CatalogDirectory? directory;
  final CatalogAgent? agent;
  final bool isAgent;
  final List<CatalogSession> sessions;
  final int depth;
  SessionSignal get signal {
    // A group is finished only when every child has a confirmed end.
    if (sessions.any((s) => s.signal == SessionSignal.failed))
      return SessionSignal.failed;
    if (sessions.any((s) => s.signal == SessionSignal.attention))
      return SessionSignal.attention;
    if (sessions.any((s) => s.signal == SessionSignal.running))
      return SessionSignal.running;
    if (sessions.isNotEmpty &&
        sessions.every((s) => s.signal == SessionSignal.completed))
      return SessionSignal.completed;
    return SessionSignal.none;
  }

  bool get awaiting => sessions.any((s) => s.awaiting);
  bool get running => sessions.any((s) => s.running);
  bool get unfinished => sessions.any((s) => s.unfinished);
  bool get unread => sessions.any((s) => s.unread);
}

class CatalogEntry {
  CatalogEntry.group(CatalogGroup value, this.closed)
    : group = value,
      session = null,
      depth = value.depth,
      id = 'g:${value.id}';
  CatalogEntry.session(CatalogSession value, this.depth)
    : group = null,
      session = value,
      closed = false,
      id = 's:${value.id}';
  final CatalogGroup? group;
  final CatalogSession? session;
  final int depth;
  final bool closed;
  final String id;
}

/// Filtering and ordering are independent of rendering. Flatten only visible
/// branches so the list uses a single lazy viewport, including nested modes.
class CatalogProjection {
  CatalogProjection(
    CatalogData data, {
    CatalogGrouping grouping = CatalogGrouping.workspace,
    bool recent = false,
    Set<String> folds = const {},
    String host = '',
    CatalogDevice device = CatalogDevice.all,
    CatalogFilter filter = CatalogFilter.all,
    String? query,
    String? revealKey,
  }) {
    final searching = query != null;
    if (searching) {
      host = '';
      filter = CatalogFilter.all;
      recent = false;
      grouping = CatalogGrouping.workspace;
    }
    final q = query?.trim().toLowerCase() ?? '';
    bool accepts(CatalogAgent a) =>
        (host.isEmpty || host == a.host) && device.accepts(a);
    pages = data.pages.where(accepts).toList();
    final source = <CatalogSession>[];
    for (final s in data.sessions) {
      if (!accepts(s.agent) || !s.matches(q)) continue;
      all++;
      if (s.awaiting) awaiting++;
      if (s.running) running++;
      if (filter == CatalogFilter.awaiting && !s.awaiting ||
          filter == CatalogFilter.running && !s.running)
        continue;
      source.add(s);
    }
    source.sort((a, b) {
      if (!recent) {
        if (a.awaiting != b.awaiting) return a.awaiting ? -1 : 1;
        if (a.running != b.running) return a.running ? -1 : 1;
        if (a.readOnly != b.readOnly) return b.readOnly ? -1 : 1;
      }
      final activity = b.lastActivity.compareTo(a.lastActivity);
      return activity != 0 ? activity : a.index.compareTo(b.index);
    });
    if (recent) {
      entries.addAll(source.map((s) => CatalogEntry.session(s, 0)));
      return;
    }
    final dirs = <CatalogDirectory, List<CatalogSession>>{};
    final general = <CatalogDirectory, List<CatalogSession>>{};
    for (final s in source) {
      final map = s.directory.general ? general : dirs;
      (map[s.directory] ??= []).add(s);
    }
    if (!searching && filter == CatalogFilter.all && host.isEmpty) {
      for (final dir in data.directories) {
        if (dir.remote && device == CatalogDevice.local ||
            !dir.remote && device == CatalogDevice.peer)
          continue;
        dirs.putIfAbsent(dir, () => []);
      }
    }
    dirs.addAll(general);

    bool expand(
      CatalogDirectory? dir,
      CatalogAgent? agent,
      List<CatalogSession> items, {
      int depth = 0,
      bool isAgent = false,
    }) {
      final group = CatalogGroup._(
        isAgent ? agent!.label : dir!.displayName,
        dir,
        agent,
        isAgent,
        items,
        depth,
        grouping,
      );
      final folded = !searching && folds.contains(group.id);
      final reveal =
          folded &&
          revealKey != null &&
          revealKey.isNotEmpty &&
          items.any((s) => s.key == revealKey);
      if (reveal) revealed.add(group.id);
      final closed = folded && !reveal;
      entries.add(CatalogEntry.group(group, closed));
      return !closed;
    }

    void leaves(List<CatalogSession> items, int depth) {
      entries.addAll(items.map((s) => CatalogEntry.session(s, depth)));
    }

    if (grouping == CatalogGrouping.agentWorkspace) {
      final agents =
          <CatalogAgent, Map<CatalogDirectory, List<CatalogSession>>>{};
      for (final MapEntry(key: dir, value: items) in dirs.entries) {
        for (final s in items) {
          ((agents[s.agent] ??= {})[dir] ??= []).add(s);
        }
        if (items.isEmpty) {
          for (final h in dir.hosts) {
            final agent = data.agents[h];
            if (agent != null && accepts(agent))
              (agents[agent] ??= {})[dir] = [];
          }
        }
      }
      agents.forEach((agent, branches) {
        if (!expand(
          null,
          agent,
          branches.values.expand((v) => v).toList(),
          isAgent: true,
        ))
          return;
        branches.forEach((dir, items) {
          if (expand(dir, agent, items, depth: 1)) leaves(items, 1);
        });
      });
    } else {
      dirs.forEach((dir, items) {
        if (!expand(dir, null, items)) return;
        if (grouping == CatalogGrouping.workspace) {
          leaves(items, 0);
        } else {
          final agents = <CatalogAgent, List<CatalogSession>>{};
          for (final s in items) {
            (agents[s.agent] ??= []).add(s);
          }
          agents.forEach((agent, branch) {
            if (expand(dir, agent, branch, depth: 1, isAgent: true))
              leaves(branch, 1);
          });
        }
      });
    }
  }

  final entries = <CatalogEntry>[];
  final revealed = <String>{};
  late final List<CatalogAgent> pages;
  int all = 0, awaiting = 0, running = 0;
  int count(CatalogFilter filter) => switch (filter) {
    CatalogFilter.all => all,
    CatalogFilter.awaiting => awaiting,
    CatalogFilter.running => running,
  };
  late final indices = {for (final (i, e) in entries.indexed) e.id: i};
}
