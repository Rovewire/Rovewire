import 'package:flutter/services.dart' show KeyDownEvent, LogicalKeyboardKey;

import '../design/components.dart';
import 'actions.dart';
import 'connections_data.dart';
import 'controls.dart';
import '../core/json.dart';
import 'settings_data.dart';

AgentManagement localAgents(Json status) => _LocalAgents(
  status['connections'] is Json
      ? ConnectionData(object(status['connections']))
      : null,
);

class _LocalAgents implements AgentManagement {
  const _LocalAgents(this.connections);
  final ConnectionData? connections;

  @override
  bool get canManageDirectories => connections?.updating == false;

  @override
  List<SettingsPageInfo> pages(SettingsData data) {
    final c = connections;
    final selected =
        c?.installations.where((r) => r.selected && c.selected(r.agent) == r) ??
        const [];
    final words = [
      if (c != null) '连接管理 手动添加 扫描 忽略 恢复 离线导入 同步工作区',
      if (selected.any((r) => r.enabled == true)) '停用',
      if (selected.any((r) => r.canEnable)) '启用',
    ];
    final updates = [
      '检查 安装 下载 版本 重试',
      if (c != null && c.adapters.any((a) => c.selected(a.id) != null)) '移除适配器',
      if (c != null &&
          c.adapters.any((a) => a.canRollback && c.selected(a.id) != null))
        '回滚',
    ];
    return [
      if (c != null)
        SettingsPageInfo(
          'workspaces',
          '工作区',
          '管理本机 Agent 可访问的目录',
          LucideIcons.folder,
          const {
            '已授权工作区': [
              SettingSpec('add', '目录授权', '移除授权后会保留原文件和会话。', '添加工作区 文件夹 撤销 移除'),
            ],
          },
          pane: _pane,
        ),
      if (c != null || data.hosts.isNotEmpty)
        SettingsPageInfo(
          'agents',
          'Agent 与连接',
          c != null
              ? '连接本机 Agent 后，可以同步工作区。已连接的 Agent 可读写导入的目录。'
              : '查看工作台当前可用的 Agent 和连接状态。',
          LucideIcons.share2,
          {},
          keywords: words.join(' '),
          pane: _pane,
        ),
      if (c?.hasAdapters == true)
        SettingsPageInfo(
          'adapters',
          '适配器更新',
          '更新将在下次连接时生效，当前会话可继续使用。',
          LucideIcons.refreshCw,
          {},
          keywords: updates.join(' '),
          pane: _pane,
        ),
    ];
  }

  Widget _pane(
    SettingsPageInfo page,
    SettingsData data,
    SettingsAction action,
    Widget Function(SettingSpec, Widget) anchor,
  ) {
    if (page.id == 'workspaces') {
      return DirectoryPane(
        data: data,
        connections: connections!,
        onAction: action,
        anchor: anchor,
        row: page.groups.values.first.first,
      );
    }
    return ConnectionPane(
      data: data,
      connections: connections,
      onAction: action,
      updates: page.id == 'adapters',
    );
  }

  @override
  Widget onboarding(
    SettingsData data,
    SettingsAction action,
    VoidCallback close,
  ) => AgentOnboarding(
    data: data,
    connections: connections,
    onAction: action,
    onClose: close,
  );

  @override
  AgentOverview overview(SettingsData data) {
    final directory = connections;
    final valid =
        directory?.installations
            .where((row) => !row.ignored && directory.valid(row))
            .toList() ??
        [];
    final available = <String, String>{
      for (final row in valid)
        if (!row.missing) row.agent: row.label,
    };
    final failed = valid.any(
      (row) =>
          row.error.isNotEmpty ||
          (row.selected && row.enabled == true && row.missing),
    );
    final inProgress = valid.where((row) => row.phase.isNotEmpty).firstOrNull;
    final linked = valid.any((row) => row.connected && !row.missing);
    final current =
        data.online && data.gateway == 'ready' && !data.catalogError;
    final (message, error) = switch (directory) {
      _ when data.catalogError => ('暂时无法读取 Agent 列表', true),
      _ when !current => (data.hasStatus ? '等待服务恢复后更新' : '等待本机服务', false),
      _ when directory?.scanning == true => ('正在扫描本机 Agent', false),
      _ when inProgress != null => (inProgress.phaseLabel, false),
      _ when linked => ('正在获取 Agent 状态', false),
      _ when failed => ('连接异常', true),
      _ => ('尚未连接 Agent', false),
    };
    return (
      message: message,
      error: error,
      available: current && directory != null && !directory.scanning
          ? available
          : null,
    );
  }
}

class DirectoryPane extends StatefulWidget {
  const DirectoryPane({
    super.key,
    required this.data,
    required this.connections,
    required this.onAction,
    required this.anchor,
    required this.row,
  });
  final SettingsData data;
  final ConnectionData connections;
  final SettingsAction onAction;
  final SettingSpec row;
  final Widget Function(SettingSpec, Widget) anchor;
  @override
  State<DirectoryPane> createState() => _DirectoryPaneState();
}

class _DirectoryPaneState extends State<DirectoryPane> {
  final _prompt = SettingsPrompt();
  (String, String)? _target;
  Object? _pending;
  String _notice = '';
  bool _error = false;
  bool get enabled => widget.data.canManageDirectories && _pending == null;
  bool get valid =>
      enabled &&
      widget.connections.directories
              .where((d) => d.identity == _target)
              .length ==
          1;
  @override
  void didUpdateWidget(DirectoryPane old) {
    super.didUpdateWidget(old);
    if (old.data.instance != widget.data.instance || !widget.data.online) {
      _pending = null;
      _target = null;
      _notice = '';
    }
    if (!_prompt.open || valid) return;
    _prompt.dismiss();
    _target = null;
  }

  @override
  void dispose() {
    _prompt.dismiss();
    super.dispose();
  }

  Future<void> _change([DirectoryGrant? row]) async {
    if (!enabled || _prompt.open) return;
    if (row != null) {
      _target = row.identity;
      if (!await _prompt.confirm(
            context,
            title: '移除工作区',
            detail: row.path,
            message: '从 Rovewire 移除工作区并撤销所有 Agent 对该目录的授权？原文件和会话将保留。',
            action: '确认移除',
          ) ||
          !mounted ||
          !valid ||
          _target != row.identity)
        return;
      _target = null;
    }
    final ticket = Object();
    setState(() {
      _pending = ticket;
      _notice = '';
      _error = false;
    });
    try {
      final result = await invoke(widget.onAction, 'connections', {
        'action': row == null ? 'workspace' : 'remove',
        if (row != null) 'id': row.id,
      });
      if (!mounted || _pending != ticket) return;
      _notice = widget.data.catalogError
          ? '工作区设置已保存，列表暂时无法显示。'
          : result['deferred'] == true
          ? '工作区已保存，当前任务结束后会自动同步。'
          : row == null
          ? '已保存工作区设置。'
          : '已移除工作区，原文件和会话已保留。';
    } catch (e) {
      if (!mounted || _pending != ticket || errorCode(e) == 'cancelled') return;
      _error = true;
      _notice = problem(e);
    } finally {
      if (mounted && _pending == ticket) setState(() => _pending = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final row = widget.row;
    return Section('已授权工作区', [
      widget.anchor(
        row,
        SettingRow(
          row.label,
          row.note,
          RwButton(label: '添加工作区', onPressed: enabled ? () => _change() : null),
        ),
      ),
      for (final dir in widget.connections.directories)
        Container(
          constraints: BoxConstraints(minHeight: 54 + t.density),
          padding: const EdgeInsets.symmetric(vertical: 10),
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: t.border)),
          ),
          child: Row(
            children: [
              Icon(LucideIcons.folder, size: 17, color: t.secondary),
              const SizedBox(width: 10),
              Expanded(child: Text(dir.path)),
              if (dir.offline) const Detail('离线'),
              RwIconButton(
                icon: LucideIcons.x,
                tooltip: '移除工作区 ${dir.path}',
                onPressed: enabled && dir.id.isNotEmpty && dir.path.isNotEmpty
                    ? () => _change(dir)
                    : null,
              ),
            ],
          ),
        ),
      if (!widget.data.online)
        const Detail('连接已断开，恢复后可继续管理。', live: true)
      else if (_pending != null)
        const Detail('正在保存工作区设置…', live: true)
      else if (_notice.isNotEmpty)
        Detail(_notice, error: _error, live: true),
    ]);
  }
}

class AgentOnboarding extends StatelessWidget {
  const AgentOnboarding({
    super.key,
    required this.data,
    required this.connections,
    required this.onAction,
    required this.onClose,
    this.welcome = true,
  });
  final SettingsData data;
  final ConnectionData? connections;
  final SettingsAction onAction;
  final VoidCallback onClose;
  final bool welcome;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Center(
          child: Material(
            animationDuration: Duration.zero,
            color: t.l3,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(16),
              side: BorderSide(color: t.border2),
            ),
            clipBehavior: Clip.antiAlias,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 760, maxHeight: 660),
              child: Padding(
                padding: EdgeInsets.all(
                  MediaQuery.sizeOf(context).width < 500 ? 16 : 24,
                ),
                child: DefaultTextStyle(
                  style: settingsText(context),
                  child: ConnectionPane(
                    key: ValueKey(data.instance),
                    data: data,
                    connections: connections,
                    onAction: onAction,
                    onClose: onClose,
                    welcome: welcome,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

const _labels = {
  'enable': '启用',
  'disable': '停用',
  'rollback': '回滚',
  'remove-adapter': '移除适配器',
};
const _indexHint =
    '首次离线安装非内置适配器或修复安装记录时，请将 ZIP 和同版官方签名索引放在同一目录。x64 使用 index.json，ARM64 使用 index-arm64.json。';

class ConnectionPane extends StatefulWidget {
  const ConnectionPane({
    super.key,
    required this.data,
    required this.connections,
    required this.onAction,
    this.updates = false,
    this.onClose,
    this.welcome = false,
  });
  final SettingsData data;
  final ConnectionData? connections;
  final SettingsAction onAction;
  final bool updates, welcome;
  final VoidCallback? onClose;
  @override
  State<ConnectionPane> createState() => _ConnectionPaneState();
}

class _ConnectionPaneState extends State<ConnectionPane> {
  final _prompt = SettingsPrompt();
  final _pending = <String, String>{};
  ConnectionData? get data => widget.connections;
  bool get standalone => widget.onClose != null;
  bool get enabled => widget.data.online && data != null && !_saving;
  bool get setup => widget.welcome && data?.showOnboarding == true;
  String _message = '';
  ({String id, String code})? _reported;
  bool _error = false, _saving = false, _attempted = false;
  int _generation = 0, _request = 0;
  ({String action, String agent, Object target})? _confirming;
  bool get valid {
    final p = _confirming;
    return p != null &&
        enabled &&
        !_pending.containsKey(p.agent) &&
        data!.target(p.action, p.agent) == p.target;
  }

  @override
  void initState() {
    super.initState();
    _enter();
  }

  void _enter() {
    final generation = _generation;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _generation != generation || !enabled) return;
      final c = data!;
      if (!widget.updates && !c.scanning) _act('scan');
      if (widget.updates && c.configured && !c.checking && !c.downloading)
        _act('check-updates');
    });
  }

  @override
  void didUpdateWidget(ConnectionPane old) {
    super.didUpdateWidget(old);
    if (old.data.instance != widget.data.instance ||
        old.data.online != widget.data.online ||
        old.updates != widget.updates ||
        (old.connections == null) != (widget.connections == null)) {
      _generation++;
      _message = '';
      _confirming = null;
      _saving = false;
      _pending.clear();
      if (old.data.instance != widget.data.instance) _attempted = false;
      _enter();
    }
    final reported = _reported;
    if (reported != null &&
        data?.installations.any(
              (r) =>
                  r.id == reported.id &&
                  (r.error == reported.code || r.connected),
            ) ==
            true) {
      // The snapshot may arrive after the action failed. Let the specific
      // installation own the error rather than keeping a second footer.
      _message = '';
      _reported = null;
    }
    if (_prompt.open && !valid) {
      _confirming = null;
      _prompt.dismiss();
    }
  }

  @override
  void dispose() {
    _prompt.dismiss();
    super.dispose();
  }

  Future<void> _close() async {
    if (!setup || !enabled || _attempted) {
      // Ignore late completions after the user explicitly dismissed setup.
      _generation++;
      widget.onClose?.call();
      return;
    }
    final generation = _generation;
    setState(() {
      _attempted = _saving = true;
      _error = false;
      _message = '正在保存偏好，可直接关闭。';
    });
    try {
      await invoke(widget.onAction, 'connections', {'action': 'later'});
      if (mounted && _generation == generation) widget.onClose?.call();
    } catch (_) {
      if (mounted && _generation == generation)
        setState(() {
          _saving = false;
          _error = true;
          _message = '未能保存偏好。下次启动时可能再次提示配置。';
        });
    }
  }

  Future<void> _act(
    String action, {
    String? id,
    String? agent,
    bool signed = false,
  }) async {
    final key = action == 'cancel' || action == 'confirm'
        ? 'decision-$id'
        : agent ?? action;
    if (!enabled || _pending.containsKey(key)) return;
    final generation = _generation;
    final request = ++_request;
    setState(() {
      _pending[key] = action;
      _reported = null;
      _message = '';
      _error = false;
    });
    try {
      final result = await invoke(widget.onAction, 'connections', {
        'action': action,
        'id': ?id,
      });
      if (!mounted || generation != _generation) return;
      if (action == 'remove-adapter') _message = removalResult(result);
      if (widget.welcome && (action == 'sync' || action == 'workspace'))
        widget.onClose?.call();
    } catch (e) {
      if (!mounted ||
          generation != _generation ||
          errorCode(e) == 'cancelled' ||
          (request != _request &&
              (action == 'scan' || action == 'check-updates')))
        return;
      final code = errorCode(e);
      if (action == 'sync' && code == 'wait_confirmation') {
        _message = '工作区已保存，当前任务结束后会自动同步。';
      } else if (!data!.installations.any(
        (r) =>
            r.id == id && code.isNotEmpty && r.error == code && r.phase.isEmpty,
      )) {
        _error = true;
        if (id != null && code.isNotEmpty) _reported = (id: id, code: code);
        final hint =
            signed && const {'invalid_index', 'invalid_package'}.contains(code)
            ? _indexHint
            : '';
        _message = '${action == 'scan' ? '未能扫描本机安装。' : ''}${problem(e)}$hint';
      }
    } finally {
      if (mounted && generation == _generation)
        setState(() => _pending.remove(key));
    }
  }

  Future<void> _lifecycle(String action, Installation row) async {
    final agent = row.agent, target = data?.target(action, row.agent);
    if (_prompt.open ||
        !enabled ||
        target == null ||
        _pending.containsKey(agent))
      return;
    if (action != 'enable') {
      final label = _labels[action]!;
      final a = data!.adapter(agent);
      final text = switch (action) {
        'rollback' =>
          '将适配器从 ${a!.current} 回滚到 ${a.rollback}。下次连接时生效，当前会话继续使用原版本。',
        'disable' => '将断开此 Agent 并停止自动连接。保留适配器、工作区授权和会话，可随时重新启用。',
        _ => '将断开此 Agent，移除适配器选择和回滚记录，并尝试清理已验证的缓存包。保留 Agent 程序、工作区授权和会话。',
      };
      _confirming = (agent: agent, action: action, target: target);
      final confirmed = await _prompt.confirm(
        context,
        title: '${row.label} · $label',
        detail: row.path,
        message: text,
        action: '确认$label',
        danger: action != 'rollback',
      );
      if (!mounted || !confirmed || !valid || _confirming?.target != target)
        return;
      _confirming = null;
    }
    await _act(action, id: row.id, agent: agent);
  }

  Widget _life(String action, Installation row) {
    final can =
        enabled &&
        !_pending.containsKey(row.agent) &&
        data!.target(action, row.agent) != null;
    final run = can ? () => _lifecycle(action, row) : null;
    return Semantics(
      label: '${_labels[action]} · ${row.label}',
      child: switch (action) {
        'enable' => RwButton(label: '启用', onPressed: run),
        'disable' => QuietButton('停用', run, icon: LucideIcons.power),
        _ => QuietButton(_labels[action]!, run),
      },
    );
  }

  Widget _button(
    String text,
    String action, {
    String? id,
    String? agent,
    bool disabled = false,
    bool outlined = false,
    bool signed = false,
  }) {
    final run = enabled && !disabled && !_pending.containsKey(agent ?? action)
        ? () => _act(action, id: id, agent: agent, signed: signed)
        : null;
    return outlined
        ? RwButton(label: text, onPressed: run)
        : QuietButton(text, run);
  }

  Widget _update(AdapterInfo a) {
    if (a.percent != null)
      return Detail(
        _pending[a.id] == 'rollback' ? '正在验证版本…' : '正在更新 ${a.percent}%',
        live: true,
      );
    return _button(
      a.error.isNotEmpty ? '重试' : '更新至 ${a.latest}',
      'update',
      id: a.id,
      agent: a.id,
      disabled:
          a.id.isEmpty || data!.checking || _pending.containsKey('update'),
      outlined: true,
    );
  }

  Widget _actions(List<Widget> items) => Wrap(
    spacing: 5,
    runSpacing: 6,
    alignment: WrapAlignment.end,
    crossAxisAlignment: WrapCrossAlignment.center,
    children: items,
  );
  Widget _tools(ConnectionData c) {
    final busy =
        c.downloading ||
        _pending.values.any(
          (action) => action == 'update' || _labels.containsKey(action),
        );
    final scanning =
        c.scanning ||
        _pending.containsKey('scan') ||
        _pending.containsKey('add');
    final checking = c.checking || _pending.containsKey('check-updates');
    final actions = [
      if (widget.updates && c.indexStatus.isNotEmpty) Detail(c.indexStatus),
      if (widget.updates && c.configured)
        _button(
          checking
              ? '正在检查…'
              : c.indexStatus.isEmpty
              ? '检查更新'
              : '重试',
          'check-updates',
          disabled: checking || busy,
        ),
      if ((widget.updates || standalone) && c.updatesAvailable)
        _button(
          '全部更新',
          'update',
          id: 'all',
          disabled: busy || checking,
          outlined: true,
        ),
      if (!widget.updates) ...[
        if (widget.welcome && c.installations.any((r) => r.connected))
          _button(
            '添加工作区',
            'workspace',
            disabled: !widget.data.canManageDirectories,
          ),
        QuietButton(
          '手动添加',
          enabled && !scanning ? () => _act('add') : null,
          icon: LucideIcons.plus,
        ),
        RwButton(
          label: scanning ? '扫描中…' : '重新扫描',
          primary: true,
          icon: LucideIcons.refreshCw,
          onPressed: enabled && !scanning ? () => _act('scan') : null,
        ),
      ],
    ];
    return actions.isEmpty
        ? const SizedBox.shrink()
        : Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: _actions(actions),
          );
  }

  Widget _row(
    String name,
    List<Widget> details,
    List<Widget> actions, {
    bool offline = false,
    Widget? state,
  }) {
    final t = context.rw;
    final copy = Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 6),
          child: AgentBadge(
            name,
            size: 28,
            offline: offline,
            surface: standalone ? t.l3 : t.l0,
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Wrap(
                spacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    name,
                    style: const TextStyle(fontWeight: FontWeight.w500),
                  ),
                  if (state != null) state,
                ],
              ),
              for (final item in details)
                Padding(padding: const EdgeInsets.only(top: 3), child: item),
            ],
          ),
        ),
      ],
    );
    return Container(
      padding: EdgeInsets.symmetric(vertical: 16 + t.density),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: t.border)),
      ),
      child: LayoutBuilder(
        builder: (context, b) {
          if (actions.isEmpty) return copy;
          if (b.maxWidth < 520 ||
              MediaQuery.textScalerOf(context).scale(t.uiSize) > 18) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [copy, const SizedBox(height: 10), _actions(actions)],
            );
          }
          return Row(
            children: [
              Expanded(child: copy),
              const SizedBox(width: 12),
              ConstrainedBox(
                constraints: BoxConstraints(maxWidth: b.maxWidth * .48),
                child: _actions(actions),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _adapter(AdapterInfo a) {
    final c = data!,
        selected = c.selected(a.id),
        pending = _labels[_pending[a.id]];
    return _row(
      c.adapterLabel(a),
      [
        Detail(
          [
            a.version,
            if (pending != null)
              '正在$pending…'
            else if (selected?.enabled == false)
              '已停用',
          ].join(' · '),
        ),
        if (a.notes.isNotEmpty) Detail(a.notes),
        if (a.error.isNotEmpty)
          Detail(problem(a.error), error: true)
        else if (a.restart)
          const Detail('下次连接生效', success: true),
      ],
      [
        if (a.percent != null || a.available) _update(a),
        if (selected != null && a.canRollback) _life('rollback', selected),
        if (selected != null) _life('remove-adapter', selected),
      ],
      offline: selected?.enabled == false,
    );
  }

  Widget _installation(Installation row) {
    final c = data!, agent = row.agent, id = row.id;
    final selected = !standalone && row == c.selected(agent);
    final a = c.adapter(agent);
    final busy = c.busy(agent) || _pending.containsKey(agent) || !c.valid(row);
    final pending = _labels[_pending[agent]];
    final hint =
        c.signed &&
        row.enabled != null &&
        !row.connected &&
        !row.missing &&
        !row.ignored;
    final deciding = _pending['decision-$id'];
    final status = deciding == 'cancel' && row.canCancel
        ? '正在取消连接…'
        : row.phase.isNotEmpty
        ? row.phaseLabel
        : pending != null && selected
        ? '正在$pending…'
        : row.ignored
        ? '已忽略'
        : row.missing
        ? '未找到安装，请重新扫描'
        : selected && row.canEnable
        ? '已停用'
        : '';
    final actions = <Widget>[
      if (row.connected &&
          !busy &&
          a != null &&
          (a.available || a.percent != null))
        _update(a),
      if (row.phase.isNotEmpty) ...[
        if (deciding == null && row.phase == 'wait_confirmation')
          _button('继续切换', 'confirm', id: id, disabled: !c.valid(row)),
        if (deciding == null && row.canCancel)
          _button('取消', 'cancel', id: id, disabled: !c.valid(row)),
      ] else if (row.ignored)
        _button('恢复', 'restore', agent: agent, id: id, disabled: busy)
      else if (row.connected)
        Tooltip(
          message: '导入这些工作区，允许已连接的 Agent 读写。再次同步会保留已导入的目录。',
          child: QuietButton(
            '同步工作区',
            enabled && !busy && widget.data.canManageDirectories
                ? () => _act('sync', agent: agent, id: id)
                : null,
            icon: LucideIcons.folder,
          ),
        )
      else ...[
        if (!row.missing) ...[
          if (selected && row.canEnable)
            _life('enable', row)
          else
            _button(
              '连接',
              'connect',
              agent: agent,
              id: id,
              disabled: busy,
              outlined: true,
            ),
          Tooltip(
            message: hint ? _indexHint : '选择官方适配器 ZIP',
            child: _button(
              '离线导入',
              'offline',
              agent: agent,
              id: id,
              disabled: busy,
              signed: hint,
            ),
          ),
        ],
        _button('忽略', 'ignore', agent: agent, id: id, disabled: busy),
      ],
      if (selected && row.phase.isEmpty && row.enabled == true)
        _life('disable', row),
    ];
    return _row(
      row.label,
      [
        if (row.path.isNotEmpty) Detail(row.path),
        if (row.connected && row.counts.isNotEmpty) Detail(row.counts),
        if (status.isNotEmpty) Detail(status, live: true),
        if (row.connected &&
            a != null &&
            a.error.isNotEmpty &&
            a.error != row.error)
          Detail(problem(a.error), error: true)
        else if (row.connected && a?.restart == true)
          Detail('已安装 ${a!.current}，下次连接生效', success: true),
        if (row.error.isNotEmpty && row.phase.isEmpty)
          Detail(
            problem(row.error) +
                (hint &&
                        const {
                          'invalid_index',
                          'invalid_package',
                        }.contains(row.error)
                    ? _indexHint
                    : ''),
            error: true,
          ),
      ],
      actions,
      offline: !row.connected,
      state: Wrap(
        spacing: 8,
        children: [
          if (row.version.isNotEmpty) Detail(row.version),
          if (row.connected && status.isEmpty)
            const StatusLabel('已连接', good: true),
        ],
      ),
    );
  }

  Widget _list(ConnectionData c) {
    if (widget.updates && c.adapters.isEmpty)
      return Detail(c.checking ? '正在检查更新…' : '当前没有可用的适配器。');
    if (!widget.updates && c.installations.isEmpty)
      return Detail(c.scanning ? '正在查找本机安装…' : '未发现支持的安装。可手动选择程序或软件包入口。');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (widget.updates)
          for (final row in c.adapters) _adapter(row)
        else
          for (final row in c.installations) _installation(row),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = data;
    final offline = !widget.data.online || c == null;
    final notice = offline
        ? setup
              ? '连接暂不可用。下次启动时可能再次提示配置。'
              : '连接已断开，恢复后可继续管理。'
        : _message;
    final t = context.rw;
    if (standalone) {
      return PopScope(
        canPop: false,
        onPopInvokedWithResult: (p, _) {
          if (!p) _close();
        },
        child: FocusScope(
          autofocus: true,
          onKeyEvent: (_, e) {
            if (e is KeyDownEvent &&
                e.logicalKey == LogicalKeyboardKey.escape) {
              _close();
              return KeyEventResult.handled;
            }
            return KeyEventResult.ignored;
          },
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Flexible(
                child: RwScrollView(
                  padding: const EdgeInsetsDirectional.only(end: 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          const RovewireMark(width: 38),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  widget.welcome ? '连接本机 Agent' : 'Agent 与连接',
                                  style: TextStyle(
                                    fontSize: t.uiSize + 7,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const Detail(
                                  '连接后可同步工作区，或只添加一个文件夹。已连接的 Agent 可读写导入的目录。',
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 18),
                      if (c != null) ...[_tools(c), _list(c)],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),
              Wrap(
                alignment: WrapAlignment.end,
                runSpacing: 6,
                spacing: 12,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  if (notice.isNotEmpty)
                    Detail(notice, error: _error, live: true),
                  QuietButton(
                    setup ? (offline || _attempted ? '仅本次关闭' : '稍后配置') : '完成',
                    _close,
                  ),
                ],
              ),
            ],
          ),
        ),
      );
    }
    return Padding(
      padding: EdgeInsets.only(
        top: (MediaQuery.sizeOf(context).height * .04).clamp(22, 36),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (c == null)
            for (final h in widget.data.hosts)
              _row(
                h.name,
                [if (h.version.isNotEmpty) Detail(h.version)],
                [],
                state: StatusLabel(
                  !widget.data.connected
                      ? '正在重连'
                      : h.connected
                      ? '已连接'
                      : '未连接',
                  good: h.connected && widget.data.connected,
                ),
                offline: !h.connected || !widget.data.connected,
              )
          else ...[
            _tools(c),
            if (notice.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Detail(notice, error: _error, live: true),
              ),
            _list(c),
          ],
        ],
      ),
    );
  }
}
