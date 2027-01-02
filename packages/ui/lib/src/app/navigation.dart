part of 'workbench.dart';

class _Visit {
  const _Visit({this.target, this.page, this.more = false});
  final bool more;
  final SessionTarget? target;
  final String? page;
  bool same(_Visit other) {
    if (page != other.page || more != other.more) return false;
    final item = target;
    return item == null
        ? other.target == null
        : other.target != null && item.matches(other.target!.pointer);
  }
}

extension _Navigation on _WorkbenchState {
  void _visit(_Visit next) {
    if (_place.same(next)) return;
    _past.add(_place);
    if (_past.length > 60) _past.removeAt(0);
    _future.clear();
    _place = next;
  }

  Future<void> _travel(bool forward) async {
    if (_moving || s.selecting) return;
    final source = forward ? _future : _past, dest = forward ? _past : _future;
    _modify(() => _moving = true);
    final n = ++_action;
    try {
      while (source.isNotEmpty && mounted && n == _action) {
        final next = source.removeLast();
        final t = next.target;
        if (t != null) {
          final row = directory.rowFor(t);
          if (row == null ||
              !directory.allowed(t) ||
              t.readOnly && row['mode'] != 'read')
            continue;
          await s.open(row, expected: t);
          if (!mounted || n != _action) return;
          if (!s.online || !t.matches(s.current!.value)) continue;
        } else if (next.page == null && !next.more) {
          s.leave();
        }
        dest.add(_place);
        _modify(() {
          _place = next;
          _more = next.more;
          _page = next.page;
          _diagnostics = null;
          _list = false;
        });
        if (_page != null) _settings.currentState?.navigate(_page!);
        break;
      }
    } finally {
      _modify(() => _moving = false);
    }
  }

  void _saveLayout() {
    _layoutChanged = true;
    unawaited(
      _guard(
        () => runtime.records.save('layout-v1', {
          'collapsed': _hidden,
          if (_sidebarWidth != null) 'width': _sidebarWidth,
          if (_sidebarLayout.isNotEmpty) 'sidebar': _sidebarLayout,
        }),
      ),
    );
  }

  // The control being used is removed from the semantics tree. Move focus
  // to its visible counterpart only after that button has been mounted.
  void _focusToggle() {
    if (desktop || _narrow) return;
    final target = _hidden ? _expand : _collapse;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted ||
          _narrow ||
          target != (_hidden ? _expand : _collapse) ||
          target.context == null ||
          !target.canRequestFocus ||
          ModalRoute.isCurrentOf(context) == false)
        return;
      target.requestFocus();
    });
  }

  void _leaveOpeningPane() {
    if (!s.selecting) return;
    // Back during a read must not reopen the pane on a late response.
    ++_action;
    s.leave();
  }

  void _toggle({bool fromButton = false}) {
    if (_narrow && _more) return _closeMore();
    if (_narrow && !_list) _leaveOpeningPane();
    final focus = FocusManager.instance.primaryFocus;
    final fromSidebar =
        focus?.context?.findAncestorWidgetOfExactType<CatalogSidebar>() != null;
    _modify(() {
      if (_narrow) {
        _list = !_list;
      } else {
        _hidden = !_hidden;
      }
    });
    if (fromButton ||
        fromSidebar ||
        _expand.hasFocus ||
        _collapse.hasFocus ||
        focus is FocusScopeNode ||
        focus == null) {
      _keyTarget.requestFocus();
      _focusToggle();
    }
    if (!_narrow) _saveLayout();
  }

  void _backToList() {
    if (_narrow && _more) return _closeMore();
    // Only stacked navigation unwinds the current layer. Restoring the
    // left column on a wide screen must not consume a right-pane action.
    if (_narrow) {
      if (_pane.currentState?.closeTool() == true) return;
      _leaveOpeningPane();
      _modify(() => _list = true);
    } else {
      _modify(() => _hidden = false);
      _focusToggle();
      _saveLayout();
    }
  }

  void _openFromSidebar(Json row) {
    final direction = _narrow || _more || _lastSelection == 0
        ? null
        : _sidebar.currentState?.directionTo(
            s.openingTarget?.key ?? s.current?.key,
            row,
          );
    unawaited(_open(row, direction: direction));
  }

  Future<void> _open(
    Json row, {
    String? after,
    RwSwitchDirection? direction,
  }) async {
    final n = ++_action;
    if (_more || _page != null || _diagnostics != null || _notice != null)
      _modify(() {
        _more = false;
        _page = null;
        _diagnostics = null;
        _notice = null;
      });
    _recent = null;
    final revision = object(directory.status['lan'])['revision'];
    if (row['dial'] == true) {
      try {
        final connected = await runtime.settingsAction('pairing', {
          'action': 'direct',
          'id': row['deviceId'],
          'mark': row['mark'],
          'revision': revision,
        });
        if (!mounted || n != _action) return;
        await directory.refresh();
        if (!mounted || n != _action) return;
        final current = objects(
          object(directory.status['lan'])['networks'],
        ).firstOrNull;
        final verified = directory.sessions
            .where(
              (item) =>
                  item['deviceId'] == row['deviceId'] &&
                  item['shareId'] == row['shareId'] &&
                  item['host'] == row['host'] &&
                  item['mark'] == row['mark'] &&
                  item['dial'] != true,
            )
            .singleOrNull;
        if (verified == null ||
            current == null ||
            current['id'] != connected['network']) {
          throw const ClientFailure('changed');
        }
        return await _open(verified, after: after, direction: direction);
      } catch (e) {
        if (mounted && n == _action) _report(e);
      }
      return;
    }
    if (row['recent'] != null && row['deviceId'] != null) {
      final offline = row['offline'] == true;
      if (offline) s.leave();
      unawaited(
        runtime
            .settingsAction('pairing', {
              'action': 'recent',
              'id': row['recent'],
              'revision': revision,
            })
            .then((value) {
              if (!mounted ||
                  n != _action ||
                  revision != object(directory.status['lan'])['revision'] ||
                  !offline && !s.selecting)
                return;
              _modify(() {
                _recentAction = n;
                _recent = {...value, 'offline': offline, 'revision': revision};
                _list = false;
              });
            })
            .catchError((Object e) {
              if (offline && mounted && n == _action) _report(e);
            }),
      );
      if (offline) return;
    }
    final prior = s.selection;
    final work = s.open(row);
    // open starts its revision synchronously. Keep the same direction for
    // the outgoing pane, any loading state and the verified conversation.
    if (direction != null && s.selection != prior) {
      _sessionSwitch = (selection: s.selection, direction: direction);
    }
    final opening = _narrow && _list && s.selecting;
    if (opening) _modify(() => _list = false);
    _keyTarget.requestFocus();
    await work;
    if (!mounted || n != _action) return;
    if (_recentAction == n && _recent != null) _modify(() => _recent = null);
    if (!s.online) {
      if (opening && !s.selecting) _modify(() => _list = true);
      return;
    }
    if (!SessionTarget(row).matches(s.current!.value)) return;
    // Reopening the active row on a phone does not create a new binding.
    if (_list) _modify(() => _list = false);
    _visit(_Visit(target: s.activeTarget));
    if (after == 'activity') {
      final selection = s.selection;
      // The title bar and summary share the incoming conversation's scope.
      // A menu selection can finish before its pane has mounted.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted &&
            _action == n &&
            s.online &&
            s.selection == selection &&
            _page == null &&
            _diagnostics == null &&
            !(_narrow && _list)) {
          _pane.currentState?.showSummary();
        }
      });
      WidgetsBinding.instance.ensureVisualUpdate();
    } else if (after == 'files') {
      _inspect('files');
    }
  }

  Future<void> _create(String host, String workspace) async {
    if (s.selecting) return;
    ++_action;
    _modify(() {
      _more = false;
      _page = null;
      _diagnostics = null;
      _list = false;
      _notice = null;
    });
    await s.create(host, workspace);
  }

  Future<void> _begin(
    String host,
    String workspace,
    EditorRecord source,
  ) async {
    if (!directory.online ||
        s.selecting ||
        _pickingDirectory ||
        source.text.trim().isEmpty)
      return;
    final n = ++_action;
    final raw = source.text;
    final revision = source.revision;
    final editors = s.editors;
    final instance = directory.instance;
    final opening = s.selection;
    final original = catalog.agents[host];
    if (original == null) return;
    bool active() =>
        mounted &&
        n == _action &&
        opening == s.selection &&
        directory.online &&
        directory.instance == instance &&
        catalog.agents[host]?.ref == original.ref &&
        source.revision == revision &&
        !s.selecting;
    await _guard(() async {
      await editors.flush();
      if (!active()) return;
      if (workspace.isEmpty) {
        if (original.remote ||
            !original.connected ||
            directory.status['connections'] is! Json)
          return;
        final origin = SessionTarget({'host': host, 'hostRef': original.ref});
        final scope = origin.localKey(directory.status);
        if (source.scope != 'start/$scope') return;
        _pickingDirectory = true;
        try {
          final reply = await directory.api.call(
            ClientRequest(Endpoint.pickWorkspace, key: host),
          );
          if (!active() || reply['cancelled'] == true) return;
          workspace = string(reply['workspaceId']);
          if (workspace.isEmpty)
            throw const ClientFailure('workspace_unavailable');
          await directory.refresh();
          if (!active() || origin.localKey(directory.status) != scope) return;
          final target = catalog.agents[host];
          if (target == null ||
              !catalog.directories.any((w) => w.target(target) == workspace)) {
            throw const ClientFailure('workspace_unregistered');
          }
        } on ClientFailure catch (failure) {
          if (active() && failure.code != 'cancelled') rethrow;
          return;
        } finally {
          _pickingDirectory = false;
        }
      }
      if (!active()) return;
      if (!await s.create(host, workspace) || !mounted || n != _action) return;
      final destination = s.editor;
      if (destination == null ||
          destination.text.isNotEmpty ||
          !s.writable ||
          s.busy)
        return;
      final version = s.selection;
      if (!s.prepareFirstTurn(raw, version)) return;
      await editors.flush();
      if (!mounted || n != _action || s.selection != version) return;
      if (source.revision == revision)
        await editors.clearSent(source, recordKey('text', raw));
      if (!mounted ||
          n != _action ||
          s.selection != version ||
          destination.text != raw)
        return;
      await s.action('submit', {
        'mode': 'start',
        'text': raw.trim(),
        'files': <String>[],
      }, version: version);
    });
  }

  void _new() => unawaited(
    showCatalogCreate(
      context,
      data: catalog,
      live: runtime.catalog,
      onCreate: _create,
      onAction: _catalogAction,
    ),
  );
  void _search() => unawaited(
    showCatalogSearch(
      context,
      data: catalog,
      live: runtime.catalog,
      onSelect: _open,
      onAction: _catalogAction,
    ),
  );
  void _zoom(double next) => unawaited(
    _guard(
      () => prefs.update({'zoom': (next.clamp(.8, 1.5) * 100).round() / 100}),
    ),
  );

  Future<void> _newWorkspace() async {
    if (_pickingDirectory ||
        !catalog.canAdd ||
        !catalog.canCreate ||
        s.selecting)
      return;
    if (!catalog.managed) return _mountDirectory(false);
    if (!_data().canManageDirectories) return;
    final instance = directory.instance;
    _pickingDirectory = true;
    try {
      final result = await invoke(runtime.settingsAction, 'connections', {
        'action': 'workspace',
      });
      if (mounted &&
          directory.instance == instance &&
          result['deferred'] == true) {
        _modify(() => _notice = '工作区已保存，当前任务结束后会自动同步。');
      }
    } on ClientFailure catch (error) {
      if (mounted &&
          directory.instance == instance &&
          error.code != 'cancelled')
        _report(error);
    } finally {
      _pickingDirectory = false;
    }
  }

  void _closeMore() {
    _modify(() {
      _more = false;
      _list = _narrow;
      _visit(_Visit(target: s.activeTarget));
    });
  }

  void _catalogAction(String op, Json payload) {
    switch (op) {
      case 'more':
        _modify(() {
          _more = true;
          _list = false;
          _visit(const _Visit(more: true));
        });
      case 'toggleSidebar':
        _toggle(fromButton: true);
      case 'refresh':
        unawaited(directory.refresh());
      case 'loadMore':
        unawaited(
          directory.more(string(payload['host']), string(payload['page'])),
        );
      case 'settings':
        _openSettings();
      case 'connections':
        if (catalog.controllerOnly && !catalog.pairingAvailable) {
          _inspect('overview');
        } else {
          _openSettings(catalog.controllerOnly ? 'pairing' : 'agents');
        }
      case 'newWorkspace':
        unawaited(_guard(_newWorkspace));
      case 'addWorkspace':
      case 'importHistory':
        if (catalog.controllerOnly) return;
        if (directory.status['connections'] is Json) {
          _openSettings('workspaces');
        } else {
          unawaited(_mountDirectory(op == 'importHistory'));
        }
      case 'activity':
      case 'files':
        unawaited(_open(payload, after: op));
      case 'diagnostics':
        _inspect('overview');
      case 'theme':
        unawaited(_guard(() => prefs.update({'mode': payload['mode']})));
      case 'sidebarPreferences':
        // Scroll positions, folds and the active list are private to the
        // sidebar. They must not invalidate MaterialApp and every session.
        _sidebarLayout = payload;
        _saveLayout();
      case 'sidebarGrouping':
        unawaited(
          _guard(() => prefs.update({'grouping': payload['grouping']})),
        );
    }
  }

  WorkbenchCommands _commands(bool visible) => WorkbenchCommands(
    newSession: _new,
    search: _search,
    settings: _openSettings,
    diagnostics: () => _inspect('overview'),
    addDirectory: () => _catalogAction('addWorkspace', const {}),
    toggleSidebar: _toggle,
    panelGroup: _panelGroup,
    zoom: _zoom,
    scale: prefs.zoom,
    sidebarOpen: visible,
    sidebarToolsVisible:
        visible &&
        !_narrow &&
        _page == null &&
        _diagnostics == null &&
        !_guided,
    back: _past.isEmpty || _moving ? null : () => _travel(false),
    forward: _future.isEmpty || _moving ? null : () => _travel(true),
    find: !_more && _lastSelection != 0 && _page == null && _diagnostics == null
        ? () => _pane.currentState?.search()
        : null,
  );

  Map<ShortcutActivator, VoidCallback> _keys(WorkbenchCommands commands) {
    final result = <ShortcutActivator, VoidCallback>{};
    void bind(
      LogicalKeyboardKey key,
      VoidCallback action, {
      bool shift = false,
    }) {
      result[SingleActivator(
            key,
            control: true,
            shift: shift,
            includeRepeats: false,
          )] =
          action;
      result[SingleActivator(
            key,
            meta: true,
            shift: shift,
            includeRepeats: false,
          )] =
          action;
    }

    void increase() => _zoom(prefs.zoom + .1);
    bind(LogicalKeyboardKey.keyK, _search);
    bind(LogicalKeyboardKey.keyN, _new);
    bind(LogicalKeyboardKey.comma, _openSettings);
    bind(LogicalKeyboardKey.keyB, _toggle);
    if (commands.find != null) bind(LogicalKeyboardKey.keyF, commands.find!);
    bind(LogicalKeyboardKey.equal, increase);
    bind(LogicalKeyboardKey.equal, increase, shift: true);
    bind(LogicalKeyboardKey.numpadAdd, increase);
    bind(LogicalKeyboardKey.minus, () => _zoom(prefs.zoom - .1));
    bind(LogicalKeyboardKey.digit0, () => _zoom(1));
    if (commands.back != null)
      result[const SingleActivator(LogicalKeyboardKey.arrowLeft, alt: true)] =
          commands.back!;
    if (commands.forward != null)
      result[const SingleActivator(LogicalKeyboardKey.arrowRight, alt: true)] =
          commands.forward!;
    if (_diagnostics != null) {
      result[const SingleActivator(LogicalKeyboardKey.escape)] =
          _hideDiagnostics;
    } else if (_more && _page == null) {
      result[const SingleActivator(LogicalKeyboardKey.escape)] = _closeMore;
    } else if (_page == null && !(_narrow && _list)) {
      result[const SingleActivator(LogicalKeyboardKey.escape)] = () =>
          _pane.currentState?.dismissSummary();
    }
    return result;
  }
}
