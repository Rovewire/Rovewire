import 'dart:convert';
import 'package:flutter/services.dart' show KeyDownEvent, LogicalKeyboardKey;
import '../design/components.dart';
import 'actions.dart';
import 'controls.dart';
import 'diagnostic_data.dart';
import 'settings_data.dart';

/// Export aggregate health only. No raw identifiers, host-provided strings,
/// file names, grant contents, prompts, timing IDs or invitation material.
String redactedDiagnostics(SettingsData data) =>
    const JsonEncoder.withIndent('  ').convert({
      'gateway': const {'ready', 'starting', 'error'}.contains(data.gateway)
          ? data.gateway
          : 'unknown',
      'connected': data.connected,
      'sessionReady': data.sessionReady,
      'hosts': data.hosts.length,
      'onlineHosts': data.hosts.where((h) => h.connected).length,
      'paired': data.lan?.peer != null,
      'activeSession': data.current != null,
      'running': data.current?.running == true,
      'gapCount': data.current?.gapCount ?? 0,
      'featureCount': data.current?.features.length ?? 0,
      'timingCount': data.current?.timing.length ?? 0,
    });

class DiagnosticsDrawer extends StatefulWidget {
  const DiagnosticsDrawer({
    super.key,
    required this.data,
    required this.onClose,
    this.initialTab = 'overview',
    this.onRetry,
    this.onManageAgents,
    this.onExport,
    this.onOpenLink,
    this.onPickFiles,
    this.onSaveFileCopy,
    this.onToggleFileAttachment,
    this.onTabChanged,
    this.fileContext,
    this.embedded = false,
    this.fromSettings = true,
    this.handleBack = true,
  });
  final SettingsData data;
  final VoidCallback onClose;
  final VoidCallback? onManageAgents;
  final String initialTab;
  final Future<void> Function()? onRetry, onPickFiles;
  final Future<void> Function(String)? onExport, onSaveFileCopy;
  final Future<void> Function(Uri)? onOpenLink;
  final Future<void> Function(String key, String id, bool selected)?
  onToggleFileAttachment;
  final ValueChanged<String>? onTabChanged;
  final Widget? fileContext;
  final bool embedded, fromSettings, handleBack;
  @override
  State<DiagnosticsDrawer> createState() => _DiagnosticsDrawerState();
}

class _DiagnosticsDrawerState extends State<DiagnosticsDrawer> {
  SettingsData get data => widget.data;
  static String _tab(String tab) =>
      const {'session', 'files'}.contains(tab) ? tab : 'overview';
  late String tab = _tab(widget.initialTab);
  final _overview = FocusNode(), _session = FocusNode();
  final _pages = PageStorageBucket();
  String _busy = '', _notice = '';
  int _limit = 30, _epoch = 0;
  bool _failed = false;
  @override
  void didUpdateWidget(DiagnosticsDrawer old) {
    super.didUpdateWidget(old);
    if (old.initialTab != widget.initialTab) tab = _tab(widget.initialTab);
    if (old.data.instance != data.instance ||
        old.data.current?.key != data.current?.key) {
      _epoch++;
      _busy = _notice = '';
      _limit = 30;
    }
  }

  @override
  void dispose() {
    _overview.dispose();
    _session.dispose();
    super.dispose();
  }

  void select(String id) {
    setState(() {
      tab = id;
      _notice = '';
    });
    (id == 'session' ? _session : _overview).requestFocus();
    widget.onTabChanged?.call(id);
  }

  Future<void> _run(
    String job,
    Future<void> Function() run, {
    String done = '',
  }) async {
    if (_busy.isNotEmpty) return;
    final epoch = _epoch;
    setState(() {
      _busy = job;
      _notice = '';
      _failed = false;
    });
    try {
      await run();
      if (mounted && epoch == _epoch) _notice = done;
    } catch (e) {
      if (mounted && epoch == _epoch && errorCode(e) != 'cancelled') {
        _failed = true;
        _notice = problem(e);
      }
    } finally {
      if (mounted && epoch == _epoch) setState(() => _busy = '');
    }
  }

  Widget _heading(String text, {Widget? state, Widget? icon}) => Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Row(
      children: [
        if (icon != null) ...[icon, const SizedBox(width: 6)],
        Expanded(
          child: Semantics(
            header: true,
            child: Text(
              text,
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
          ),
        ),
        if (state != null)
          Flexible(
            child: Align(alignment: Alignment.centerRight, child: state),
          ),
      ],
    ),
  );
  Widget _block(List<Widget> children, {bool first = false}) {
    return Container(
      padding: EdgeInsets.symmetric(vertical: first ? 18 : 17),
      decoration: first
          ? null
          : BoxDecoration(
              border: Border(top: BorderSide(color: context.rw.border)),
            ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: children,
      ),
    );
  }

  Widget _fields(Map<String, String> values, {bool mono = false}) {
    final t = context.rw;
    return LayoutBuilder(
      builder: (context, b) => Column(
        children: [
          for (final e in values.entries)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: (b.maxWidth * .35).clamp(62, 113),
                    child: Detail(e.key),
                  ),
                  Expanded(
                    child: Text(
                      e.value,
                      style: settingsText(context, size: t.uiSize - 1).copyWith(
                        fontFamily: mono || e.key == '宿主标识' ? t.mono : t.font,
                      ),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _host(DiagnosticHost h) => _block([
    _heading(
      '${h.name} ${h.version}'.trim(),
      icon: AgentBadge(h.name, offline: !h.connected, surface: context.rw.l0),
      state: StatusLabel(
        !data.online
            ? '状态待更新'
            : h.connected
            ? '已连接'
            : h.status == 'offline'
            ? '离线'
            : h.status,
        good: data.online && h.connected,
        error: data.online && !h.connected,
      ),
    ),
    _fields(h.fields),
  ]);

  Widget _agentStatus() {
    final directory = data.connections;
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
    return _block([
      _heading('Agent 连接', state: StatusLabel(message, error: error)),
      if (current && directory != null && !directory.scanning) ...[
        if (available.isNotEmpty) ...[
          Detail('已发现 ${available.length} 种本机 Agent'),
          const SizedBox(height: 10),
          Wrap(
            spacing: 18,
            runSpacing: 10,
            children: [
              for (final entry in available.entries)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    AgentBadge(entry.key, surface: context.rw.l0),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        entry.value,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
            ],
          ),
        ] else
          const Detail('未发现可用的本机 Agent。可以重新扫描或手动添加。'),
        if (widget.onManageAgents != null) ...[
          const SizedBox(height: 16),
          Align(
            alignment: Alignment.centerLeft,
            child: RwButton(
              label: '打开 Agent 与连接',
              icon: LucideIcons.plug,
              onPressed: widget.onManageAgents,
            ),
          ),
        ],
      ],
    ]);
  }

  Widget _hosts() {
    final gateway = switch (data.gateway) {
      'ready' when !data.connected || !data.sessionReady => 'Gateway 状态待更新',
      'ready' => 'Gateway 已就绪',
      'starting' => 'Gateway 正在启动',
      'error' => 'Gateway 异常',
      _ => '状态未知',
    };
    final native = data.hosts.where((h) => h.url != null).firstOrNull;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _block([
          _heading(
            '运行环境',
            state: StatusLabel(
              gateway,
              good: data.online && data.gateway == 'ready',
              error: data.gateway == 'error',
            ),
          ),
          _fields({
            '环境': data.environment.isEmpty ? '本机' : data.environment,
            '本机服务': !data.hasStatus
                ? '正在连接'
                : !data.connected || !data.sessionReady
                ? '正在重连'
                : '已响应',
            '实时通道': '${data.channelLabel} ${data.connected ? '已连接' : '重连中'}',
            if (data.model.isNotEmpty &&
                data.hosts.any((h) => h.localCredentials))
              '默认模型': data.model,
            if (native != null && widget.onOpenLink == null)
              '${native.name} 原首页': native.url!.toString(),
          }),
          if (native != null && widget.onOpenLink != null)
            Align(
              alignment: Alignment.centerLeft,
              child: QuietButton(
                '${native.name} 原首页 ↗',
                () => _run('link', () => widget.onOpenLink!(native.url!)),
              ),
            ),
          if (data.gateway == 'error')
            Detail(
              data.gatewayError.isEmpty
                  ? '本机服务不可用，请检查连接后重试。'
                  : problem(data.gatewayError),
              error: true,
            ),
        ], first: true),
        if (data.hosts.isEmpty)
          _agentStatus()
        else
          LayoutBuilder(
            builder: (context, b) {
              final two =
                  b.maxWidth >= 720 &&
                  MediaQuery.textScalerOf(context).scale(context.rw.uiSize) <
                      19;
              return Wrap(
                spacing: 36,
                children: [
                  for (final h in data.hosts)
                    SizedBox(
                      width: two ? (b.maxWidth - 36) / 2 : b.maxWidth,
                      child: _host(h),
                    ),
                ],
              );
            },
          ),
      ],
    );
  }

  Widget _sessionDetails() {
    final s = data.current;
    if (s == null)
      return const Padding(
        padding: EdgeInsets.only(top: 20),
        child: Detail('请先打开一个会话，以查看协议详情、流式时序与适配记录。'),
      );
    final t = context.rw;
    final name =
        data.hosts.where((h) => h.id == s.host).firstOrNull?.name ?? s.host;
    final mono = settingsText(
      context,
      size: t.uiSize - 1,
    ).copyWith(fontFamily: t.mono);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _block([
          _heading('会话协议标识 (R3)'),
          _fields({'Host': '$name (${s.hostRef})', ...s.fields}, mono: true),
        ], first: true),
        if (s.gapCount > 0)
          _block([
            _heading(
              '已隔离适配记录 (gap.recorded)',
              state: Detail(
                s.gapCount > s.gaps.length
                    ? '共 ${s.gapCount} 条，显示最近 ${s.gaps.length} 条'
                    : '${s.gapCount} 条',
              ),
            ),
            for (final gap in s.gaps)
              Text('${gap.$1}    cursor ${gap.$2}', style: mono),
          ]),
        if (s.timing.isNotEmpty)
          _block([
            _heading('流式时序记录'),
            RwScrollView(
              scrollDirection: Axis.horizontal,
              child: Table(
                defaultColumnWidth: const IntrinsicColumnWidth(),
                children: [
                  for (final values in [
                    const ['请求', '模式', '首段', '帧数', '字符', '状态'],
                    ...s.timing,
                  ])
                    TableRow(
                      children: [
                        for (final value in values)
                          Padding(
                            padding: const EdgeInsets.fromLTRB(0, 3, 16, 3),
                            child: Text(value, style: mono),
                          ),
                      ],
                    ),
                ],
              ),
            ),
          ]),
        if (s.features.isNotEmpty)
          _block([
            _heading('已协商能力 (${s.features.length})'),
            Wrap(
              spacing: 18,
              runSpacing: 5,
              children: [
                for (final name in s.features) Text(name, style: mono),
              ],
            ),
            const SizedBox(height: 6),
            const Detail('具体操作还受工作区授权和宿主当前状态限制。'),
          ]),
      ],
    );
  }

  Widget _file(InboxFile entry) {
    final id = entry.id, key = data.current?.key ?? '', file = entry.file;
    final enabled = _busy.isEmpty && data.online && !data.uploading;
    final canToggle =
        enabled &&
        data.bindingReady &&
        !data.workspaceBusy &&
        entry.blockReason == null &&
        widget.onToggleFileAttachment != null &&
        key.isNotEmpty;
    void toggle() => _run(
      'select',
      () => widget.onToggleFileAttachment!(key, id, !entry.selected),
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: [
          if (key.isNotEmpty)
            Tooltip(
              message: entry.blockReason ?? file.name,
              child: Tick(
                label: '附加 ${file.name}',
                selected: entry.selected,
                onTap: canToggle ? toggle : null,
              ),
            ),
          Icon(
            file.kind == 'image' ? LucideIcons.image : LucideIcons.file,
            size: 17,
            color: context.rw.secondary,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(file.name),
                Detail(entry.detail),
                if (entry.blockReason != null &&
                    key.isNotEmpty &&
                    entry.blockReason!.contains('图片'))
                  Detail(entry.blockReason!),
              ],
            ),
          ),
          if (widget.onSaveFileCopy != null)
            Semantics(
              label: '另存 ${file.name}',
              child: QuietButton(
                '另存',
                enabled && file.available
                    ? () => _run('save', () => widget.onSaveFileCopy!(id))
                    : null,
              ),
            ),
        ],
      ),
    );
  }

  Widget _inbox() {
    final selected = data.files.where((e) => e.selected).length;
    final uploading = data.uploading || _busy == 'pick';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (widget.fileContext != null) widget.fileContext!,
        _block([
          _heading('收发箱'),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            runSpacing: 6,
            spacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if (widget.onPickFiles != null)
                RwButton(
                  label: uploading ? '添加中…' : '添加文件',
                  icon: LucideIcons.plus,
                  compact: true,
                  onPressed:
                      _busy.isEmpty &&
                          data.online &&
                          !data.workspaceBusy &&
                          !uploading
                      ? () => _run('pick', widget.onPickFiles!)
                      : null,
                ),
              Detail(selected == 0 ? '单个文件 ≤ 8 MiB' : '已选 $selected / 8'),
            ],
          ),
          if (data.deliveryStatus.isNotEmpty)
            Detail(data.deliveryStatus, live: true),
          if (data.files.isEmpty)
            const Padding(
              padding: EdgeInsets.only(top: 14),
              child: Detail('收发箱为空。添加文件后可在会话中勾选发送。'),
            ),
          for (final entry in data.files.take(_limit)) _file(entry),
          if (data.files.length > _limit)
            QuietButton('显示更多文件', () => setState(() => _limit += 30)),
        ], first: widget.fileContext == null),
      ],
    );
  }

  Widget _tabs() {
    final t = context.rw;
    return Focus(
      canRequestFocus: false,
      onKeyEvent: (_, e) {
        if (e is! KeyDownEvent) return KeyEventResult.ignored;
        final next = switch (e.logicalKey) {
          LogicalKeyboardKey.arrowLeft || LogicalKeyboardKey.arrowRight =>
            tab == 'overview' ? 'session' : 'overview',
          LogicalKeyboardKey.home => 'overview',
          LogicalKeyboardKey.end => 'session',
          _ => '',
        };
        if (next.isEmpty) return KeyEventResult.ignored;
        select(next);
        return KeyEventResult.handled;
      },
      child: Container(
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: t.border)),
        ),
        child: Wrap(
          spacing: 18,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            for (final e in const {
              'overview': '宿主',
              'session': '协议与时序',
            }.entries)
              RwAction(
                focusNode: e.key == 'overview' ? _overview : _session,
                selected: e.key == tab,
                background: Colors.transparent,
                ripple: false,
                onPressed: () => select(e.key),
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    vertical: 9,
                    horizontal: 3,
                  ),
                  decoration: BoxDecoration(
                    border: Border(
                      bottom: BorderSide(
                        width: 2,
                        color: e.key == tab
                            ? t.accentBright
                            : Colors.transparent,
                      ),
                    ),
                  ),
                  child: Text(
                    e.value,
                    style: TextStyle(
                      fontSize: t.uiSize - 1,
                      fontWeight: e.key == tab
                          ? FontWeight.w600
                          : FontWeight.w400,
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final files = tab == 'files';
    final title = files ? '文件收发箱' : '连接与诊断';
    final body = switch (tab) {
      'session' => _sessionDetails(),
      'files' => _inbox(),
      _ => _hosts(),
    };
    final inset =
        !widget.embedded &&
            widget.fromSettings &&
            !files &&
            MediaQuery.sizeOf(context).width >= 1040
        ? 32.0
        : 0.0;
    final surface = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (!widget.embedded)
          Padding(
            padding: EdgeInsets.only(
              top: widget.fromSettings ? 24 : 0,
              bottom: widget.fromSettings ? 10 : 4,
            ),
            child: Row(
              children: [
                if (widget.fromSettings)
                  RwIconButton(
                    icon: LucideIcons.chevronLeft,
                    tooltip: '返回设置',
                    onPressed: widget.onClose,
                    size: 19,
                  ),
                Expanded(
                  child: Semantics(
                    header: true,
                    child: Text(
                      title,
                      style: TextStyle(
                        fontSize: t.uiSize + (widget.fromSettings ? 8 : 2),
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ),
                if (!files && widget.onExport != null)
                  RwIconButton(
                    icon: LucideIcons.copy,
                    tooltip: '复制脱敏诊断',
                    onPressed: _busy.isEmpty
                        ? () => _run(
                            'export',
                            () => widget.onExport!(redactedDiagnostics(data)),
                            done: '已复制脱敏诊断。',
                          )
                        : null,
                  ),
                if (!widget.fromSettings)
                  RwIconButton(
                    icon: LucideIcons.x,
                    tooltip: '关闭$title',
                    onPressed: widget.onClose,
                  ),
              ],
            ),
          ),
        if (!files && !widget.embedded)
          Padding(
            padding: EdgeInsets.symmetric(horizontal: inset),
            child: _tabs(),
          ),
        if (_notice.isNotEmpty) Detail(_notice, error: _failed, live: true),
        if ((!data.online || data.catalogError) && widget.onRetry != null)
          Wrap(
            alignment: WrapAlignment.end,
            children: [
              QuietButton(
                _busy == 'retry' ? '正在重试…' : '重试',
                _busy.isEmpty ? () => _run('retry', widget.onRetry!) : null,
                icon: LucideIcons.refreshCw,
              ),
            ],
          ),
        Expanded(
          child: PageStorage(
            bucket: _pages,
            child: RwScrollView(
              key: PageStorageKey((tab, data.current?.key)),
              padding: EdgeInsets.fromLTRB(inset, 0, inset, 28),
              child: files ? body : SelectionArea(child: body),
            ),
          ),
        ),
      ],
    );
    return PopScope(
      canPop: widget.embedded || !widget.handleBack,
      onPopInvokedWithResult: (popped, _) {
        if (!popped && widget.handleBack && !widget.embedded) widget.onClose();
      },
      child: Focus(
        autofocus: !widget.embedded,
        onKeyEvent: (_, e) {
          if (!widget.embedded &&
              e is KeyDownEvent &&
              e.logicalKey == LogicalKeyboardKey.escape) {
            widget.onClose();
            return KeyEventResult.handled;
          }
          return KeyEventResult.ignored;
        },
        child: Material(
          animationDuration: Duration.zero,
          color: t.l0,
          child: DefaultTextStyle(
            style: settingsText(context),
            child: SafeArea(
              child: Align(
                alignment: Alignment.topCenter,
                child: ConstrainedBox(
                  constraints: BoxConstraints(
                    maxWidth: files ? 808 : 960 + inset * 2,
                  ),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 20),
                    child: surface,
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
