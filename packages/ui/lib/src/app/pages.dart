part of 'workbench.dart';

extension _Pages on _WorkbenchState {
  void _openSettings([String page = 'general']) {
    _modify(() {
      _visit(_Visit(page: page));
      _more = false;
      _diagnostics = null;
      _page = page;
    });
    _settings.currentState?.navigate(page);
  }

  void _closeSettings() {
    _modify(() {
      _page = null;
      _diagnostics = null;
      _visit(_Visit(target: s.activeTarget));
    });
  }

  void _inspect(String tab) {
    if (_diagnostics == null) {
      final node = FocusManager.instance.primaryFocus;
      _detailsOrigin = node != null && node.ancestors.contains(_keyTarget)
          ? WeakReference(node)
          : null;
    }
    _modify(() => _diagnostics = tab);
  }

  void _hideDiagnostics() {
    if (_diagnostics == null) return;
    final node = _detailsOrigin?.target;
    final selection = s.selection;
    final page = _page;
    _detailsOrigin = null;
    _modify(() => _diagnostics = null);
    // The underlying subtree remains excluded until it is laid out again.
    if (node == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted ||
          !_focused ||
          _diagnostics != null ||
          page != _page ||
          selection != s.selection ||
          node.context?.mounted != true ||
          !node.canRequestFocus ||
          !node.ancestors.contains(_keyTarget) ||
          ModalRoute.isCurrentOf(context) != true)
        return;
      node.requestFocus();
    });
  }

  Future<void> _external(Uri url) async {
    if (!mounted ||
        !const {'http', 'https'}.contains(url.scheme) ||
        url.host.isEmpty ||
        url.userInfo.isNotEmpty)
      return;
    final open = runtime.platform.openLink;
    if (open == null) throw const ClientFailure('unsupported_capability');
    final instance = directory.instance;
    final selection = s.selection;
    final yes = await ask(
      context,
      title: '打开外部链接',
      message: url.toString(),
      accept: '打开',
    );
    if (yes &&
        mounted &&
        instance == directory.instance &&
        selection == s.selection) {
      await open(url);
    }
  }

  SettingsData _data() => SettingsData.fromJson(
    directory.status,
    directory.catalog,
    prefs.value,
    localAgents: runtime.localAgents,
    connected: catalog.connected,
    sessionReady: directory.online,
    bindingReady: s.online,
    session: s.online ? s.current!.value : null,
    inbox: runtime.files.inbox,
    selectedFiles: s.attachments.map((item) => string(item['resource_id'])),
    uploading: runtime.files.uploading,
    workspaceBusy: s.selecting,
    catalogError: directory.problem != null,
    channelLabel: desktop ? '本机通道' : 'SSE',
  );
  Widget _settingsPage(double width, String page, bool shown) =>
      ListenableBuilder(
        listenable: Listenable.merge([s, runtime.files]),
        builder: (context, _) => WorkbenchSettings(
          key: _settings,
          data: _data(),
          initialPage: page,
          onBack: _closeSettings,
          onDiagnostics: _inspect,
          desktop: desktop,
          onExit: runtime.platform.requestExit,
          sidebarWidth: width,
          onAction: runtime.settingsAction,
          visible: shown && _focused && _diagnostics == null,
          onPageChanged: (id) {
            if (!mounted || id == _page || _page == null) return;
            _modify(() {
              _visit(_Visit(page: id));
              _page = id;
            });
          },
          onImportTheme: runtime.platform.chooseFiles == null
              ? null
              : () async {
                  final selection = await runtime.platform.chooseFiles!();
                  if (selection.isEmpty) return null;
                  if (selection.length != 1 || selection.single.size > 65536)
                    throw const ClientFailure('invalid_request');
                  return utf8.decode(await selection.single.read());
                },
          onExportTheme: runtime.platform.saveBytes == null
              ? null
              : (text) => runtime.platform.saveBytes!(
                  'Rovewire-theme.json',
                  utf8.encode(text),
                ),
        ),
      );

  Widget _onboarding() {
    final data = _data();
    return data.management!.onboarding(
      data,
      runtime.settingsAction,
      () => _modify(() => _dismissed = directory.instance),
    );
  }

  Widget _diagnosticPanel(String tab, bool shown) => ListenableBuilder(
    listenable: Listenable.merge([s, runtime.files, runtime.tasks]),
    builder: (context, _) {
      final session = s.current, version = s.selection;
      final space = session == null ? null : directory.spaceFor(session.target);
      final slots = workspaceDrawerContexts(
        data: session == null || space == null || !s.online || tab != 'files'
            ? null
            : WorkspaceData.fromSnapshot(
                session.value,
                space,
                status: directory.status,
                online: s.online,
                backgroundTasks: runtime.tasks.value,
                inbox: runtime.files.inbox,
              ),
        onAction: (op, body) => s.action(op, body, version: version),
        onDenied: directory.refresh,
        onMedia: (meta) {
          if (mounted && version == s.selection && s.online) {
            unawaited(showFile(context, runtime.files, meta, version));
          }
        },
        onLocate: (point) {
          if (!mounted || version != s.selection || !s.online) return;
          _modify(() {
            _page = _diagnostics = null;
            _list = false;
          });
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted && version == s.selection)
              _pane.currentState?.locate(point);
          });
        },
      );
      return DiagnosticsDrawer(
        fileContext: slots.fileContext,
        data: _data(),
        initialTab: tab,
        handleBack: shown,
        fromSettings: _page != null,
        onOpenLink: runtime.platform.openLink == null ? null : _external,
        onClose: _hideDiagnostics,
        onManageAgents: runtime.localAgents == null
            ? null
            : () => _openSettings('agents'),
        onRetry: directory.refresh,
        onExport: runtime.platform.writeClipboard,
        onPickFiles: s.writable && runtime.platform.chooseFiles != null
            ? () async {
                await runtime.files.pick();
              }
            : null,
        onSaveFileCopy: runtime.files.save,
        onToggleFileAttachment: runtime.files.select,
      );
    },
  );

  Future<void> _mountDirectory(bool history) async {
    final instance = directory.instance;
    final agents = catalog.agents.values.where((v) => !v.remote).toList();
    if (agents.isEmpty || !directory.online) return;
    var host = agents.first;
    var scope = string(
          object(directory.catalog['importScopes'])[host.host],
          'existing',
        ),
        path = '';
    var create = false;
    final request = await showSheet<Json>(
      context,
      title: history ? '历史导入范围' : '添加工作目录',
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, update) {
          final t = ctx.rw;
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              if (history) ...[
                AnchorMenu(
                  label: '选择 Agent',
                  choices: () => [
                    for (final a in agents)
                      choice(
                        a.label,
                        () => update(() {
                          host = a;
                          scope = string(
                            object(directory.catalog['importScopes'])[a.host],
                            'existing',
                          );
                        }),
                        selected: a == host,
                        leading: AgentBadge(a.label),
                      ),
                  ],
                  child: Padding(
                    padding: const EdgeInsets.all(8),
                    child: Row(
                      children: [
                        AgentBadge(host.label),
                        const SizedBox(width: 10),
                        Expanded(child: Text(host.label)),
                        const Icon(LucideIcons.chevronDown, size: 14),
                      ],
                    ),
                  ),
                ),
                for (final item in const {
                  'existing': '已授权工作区',
                  'all': '全部本机历史目录',
                }.entries)
                  RwAction(
                    selected: item.key == scope,
                    onPressed: () => update(() => scope = item.key),
                    child: Padding(
                      padding: const EdgeInsets.all(10),
                      child: Text(item.value),
                    ),
                  ),
                if (scope == 'all')
                  Padding(
                    padding: const EdgeInsets.only(top: 9),
                    child: Text(
                      '将从此 Agent 的历史记录中发现其他本机目录。请核对授权范围。',
                      style: TextStyle(color: t.warn),
                    ),
                  ),
              ] else ...[
                Text(
                  '填写服务所在电脑上的本机目录绝对路径。',
                  style: TextStyle(color: t.secondary),
                ),
                const SizedBox(height: 10),
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: t.l2,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: t.border2),
                  ),
                  child: Padding(
                    padding: const EdgeInsets.all(10),
                    child: RwScrollArea(
                      builder: (wheel) => TextField(
                        scrollController: wheel,
                        autofillHints: null,
                        autofocus: true,
                        onChanged: (value) => update(() => path = value.trim()),
                        decoration: const InputDecoration.collapsed(
                          hintText: '工作目录',
                        ),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 8),
                RwAction(
                  onPressed: () => update(() => create = !create),
                  child: Padding(
                    padding: const EdgeInsets.all(6),
                    child: Row(
                      children: [
                        Icon(
                          create ? LucideIcons.squareCheck : LucideIcons.square,
                          size: 16,
                        ),
                        const SizedBox(width: 8),
                        const Expanded(child: Text('不存在时创建目录')),
                      ],
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 16),
              Align(
                alignment: Alignment.centerRight,
                child: RwButton(
                  label: '保存',
                  primary: true,
                  onPressed: !history && path.isEmpty
                      ? null
                      : () => Navigator.pop(
                          ctx,
                          history
                              ? {'host': host.host, 'scope': scope}
                              : {'path': path, 'create': create},
                        ),
                ),
              ),
            ],
          );
        },
      ),
    );
    if (request == null ||
        !mounted ||
        instance != directory.instance ||
        !directory.online)
      return;
    await _guard(() async {
      final result = await runtime.settingsAction('workspaces', request);
      if (result['deferred'] is! bool)
        throw const ClientFailure('invalid_response');
      if (directory.instance == instance)
        _modify(
          () => _notice = result['deferred'] == true
              ? '已保存，下次启动工作台时应用。'
              : '工作区设置已更新。',
        );
    });
  }
}
