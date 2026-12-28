import '../core/json.dart';

class DirectoryGrant {
  DirectoryGrant(Json d)
    : id = string(d['id']),
      path = string(d['path']),
      offline = d['offline'] == true;
  final String id, path;
  final bool offline;
  (String, String) get identity => (id, path);
}

class Installation {
  Installation(Json d)
    : id = string(d['id']),
      agent = string(d['agent']),
      label = string(d['label']).trim().isEmpty
          ? string(d['agent'], 'Agent')
          : string(d['label']),
      path = string(d['path']),
      version = string(d['version']),
      ignored = d['ignored'] == true,
      missing = d['missing'] == true,
      connected = d['connected'] == true,
      selected = d['selected'] == true,
      enabled = d['enabled'] is bool ? d['enabled'] as bool : null,
      phase = string(d['phase']),
      error = string(d['error']),
      percent = _percent(d['percent']) ?? 0,
      counts = _counts(object(d['counts']));
  final String id, agent, label, path, version, phase, error, counts;
  final bool ignored, missing, connected, selected;
  final bool? enabled;
  final int percent;

  static String _counts(Json counts) {
    final workspaces = integer(counts['workspaces'], -1),
        sessions = integer(counts['sessions'], -1);
    return workspaces < 0 || sessions < 0
        ? ''
        : '$workspaces 个工作区 · $sessions 个会话';
  }

  bool get canEnable => enabled == false && !connected && !ignored && !missing;
  bool get canCancel => const {
    'prepare',
    'offline',
    'download',
    'drain',
    'wait_confirmation',
    'settle',
    'release',
    'start',
  }.contains(phase);
  String get phaseLabel => switch (phase) {
    '' => '',
    'sync' => '正在同步工作区',
    'prepare' => '正在检查安装',
    'offline' => '正在校验离线包',
    'download' => '正在下载 $percent%',
    'drain' => '正在检查任务',
    'wait_confirmation' => '有任务正在运行，结束后可继续切换。',
    'settle' => '正在等待任务结束',
    'release' => '正在断开原连接',
    'start' when agent == 'dsh' => '正在启动 DSH 并加载插件…',
    'cancelling' => '正在取消连接…',
    'start' => '正在连接',
    'commit' => '正在保存连接',
    'workspace' => '请选择工作目录',
    _ => '处理中',
  };
}

int? _percent(Object? value) =>
    value is num && value.isFinite ? value.round().clamp(0, 100) : null;

class AdapterInfo {
  AdapterInfo(Json d)
    : id = string(d['id']),
      label = string(d['label']),
      current = string(d['current']),
      active = string(d['active']),
      rollback = string(d['rollback']),
      latest = string(d['latest']),
      available = d['available'] == true,
      percent = _percent(d['percent']),
      notes = string(d['notes']),
      error = string(d['error']);
  final String id, label, current, active, rollback, latest, notes, error;
  final bool available;
  final int? percent;
  bool get canRollback =>
      current.isNotEmpty && rollback.trim().isNotEmpty && current != rollback;
  bool get restart =>
      active.isNotEmpty && current.isNotEmpty && active != current;
  String get version => [
    current.isEmpty ? '未安装' : '已安装 $current',
    if (restart) '运行中 $active',
    if ((available || current.isEmpty) && latest.isNotEmpty) '可用 $latest',
  ].join(' · ');
}

class ConnectionData {
  factory ConnectionData(Json data) =>
      ConnectionData._(data, object(data['adapters']));
  ConnectionData._(Json data, Json updates)
    : showOnboarding = data['showOnboarding'] == true,
      scanning = data['scanning'] == true,
      updating = data['updating'] == true,
      hasAdapters = updates['rows'] is List,
      checking = updates['checking'] == true,
      configured = updates['configured'] != false,
      signed = updates['configured'] == true,
      indexStatus = updates['builtin'] != true
          ? ''
          : updates['invalid'] == true
          ? '索引校验失败'
          : updates['offline'] == true
          ? '无法下载更新索引'
          : '当前使用内置清单',
      installations =
          objects(data['installations']).map(Installation.new).toList()..sort(
            (a, b) => a.ignored != b.ignored
                ? a.ignored
                      ? 1
                      : -1
                : a.label.toLowerCase().compareTo(b.label.toLowerCase()),
          ),
      directories = objects(
        data['directories'],
      ).map(DirectoryGrant.new).toList(),
      adapters = objects(updates['rows']).map(AdapterInfo.new).toList();

  final bool showOnboarding,
      scanning,
      updating,
      hasAdapters,
      checking,
      configured,
      signed;
  final String indexStatus;
  final List<Installation> installations;
  final List<DirectoryGrant> directories;
  final List<AdapterInfo> adapters;
  bool get downloading => adapters.any((a) => a.percent != null);
  bool get updatesAvailable => adapters.any((a) => a.available);
  bool busy(String agent) =>
      installations.any((r) => r.agent == agent && r.phase.isNotEmpty);
  bool valid(Installation row) =>
      row.id.isNotEmpty &&
      row.agent.isNotEmpty &&
      installations.where((r) => r.id == row.id).length == 1;
  Installation? selected(String agent) {
    final choices = installations.where((r) => r.agent == agent && r.selected);
    if (choices.length != 1) return null;
    final row = choices.single;
    return row.enabled != null && valid(row) ? row : null;
  }

  AdapterInfo? adapter(String agent) =>
      adapters.where((a) => a.id == agent).firstOrNull;
  String adapterLabel(AdapterInfo a) => a.label.isNotEmpty
      ? a.label
      : installations.where((r) => r.agent == a.id).firstOrNull?.label ?? a.id;
  bool locked(String agent) =>
      scanning ||
      updating ||
      checking ||
      busy(agent) ||
      adapter(agent)?.percent != null;

  /// Confirmations authorize one installation and a particular version pair.
  /// A later snapshot can invalidate either without changing the agent name.
  Object? target(String action, String agent) {
    final row = selected(agent);
    if (row == null || locked(agent)) return null;
    final a = adapter(agent);
    final allowed = switch (action) {
      'enable' => row.canEnable,
      'disable' => row.enabled == true,
      'rollback' => a?.canRollback == true,
      'remove-adapter' => a != null,
      _ => false,
    };
    return allowed
        ? (
            row.id,
            row.path,
            row.version,
            row.enabled,
            row.connected,
            a?.current,
            a?.active,
            a?.rollback,
          )
        : null;
  }
}
