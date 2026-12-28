import 'package:flutter/services.dart' show KeyDownEvent, LogicalKeyboardKey;

import '../core/json.dart';
import '../design/components.dart';
import 'catalog.dart';
import 'panels.dart';

class DirectoryPanel extends StatefulWidget {
  const DirectoryPanel({
    super.key,
    required this.directory,
    required this.agent,
    required this.settings,
    required this.read,
    required this.apply,
    required this.close,
  });
  final Directory directory;
  final String agent;
  final SessionSettings settings;
  final Future<Json> Function(String, Json) read;
  final void Function(List<SettingChange>) apply;
  final VoidCallback close;
  @override
  State<DirectoryPanel> createState() => _DirectoryPanelState();
}

class _DirectoryPanelState extends State<DirectoryPanel> {
  final options = <SettingOption>[];
  final cursors = <String>{};
  final identities = <ModelRef>{};
  final names = <String>{};
  final ambiguousNames = <String>{};
  SessionSettings get settings => widget.settings;
  Directory get directory => widget.directory;
  bool loading = false,
      failed = false,
      stale = false,
      live = true,
      partial = false;
  String next = '';
  SettingOption? detail;
  List<SettingChange>? confirmation;
  final _navigation = FocusNode(skipTraversal: true);

  void _showLevels(SettingOption? option) {
    setState(() => detail = option);
    // Move arrow navigation to the active list on either side of a resize.
    _navigation.requestFocus();
  }

  @override
  void dispose() {
    _navigation.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    if (directory != Directory.permissions || settings.listPermissions) _load();
  }

  Future<void> _load() async {
    if (loading) return;
    setState(() {
      failed = false;
      loading = true;
    });
    try {
      final result = await widget.read(directory.name, {
        'action': directory == Directory.modes ? 'list' : 'catalog',
        if (next.isNotEmpty) 'page': next,
      });
      if (!mounted) return;
      final page = CatalogPage.fromResponse(directory, result, settings);
      stale = page.changed;
      live = page.live;
      partial = partial || page.partial;
      if (stale) {
        options.clear();
        detail = null;
        next = '';
        return;
      }
      // A provider can have hundreds of models. Pin the active model and
      // its native efforts without requiring the user to page through them.
      if (directory == Directory.models &&
          next.isEmpty &&
          page.next.isNotEmpty &&
          settings.target.id.isNotEmpty &&
          settings.target.provider.isNotEmpty &&
          !page.items.any((option) => option.model == settings.target)) {
        try {
          final response = await widget.read('reasoning', {
            'action': 'catalog',
          });
          if (!mounted) return;
          final active = CatalogPage.fromResponse(
            Directory.reasoning,
            response,
            settings,
          );
          if (active.changed) {
            stale = true;
            return;
          }
          page.items.insert(0, active.items.single);
        } catch (_) {
          // A provider failing to load must not prevent manual model browsing.
          partial = true;
        }
      }
      for (final option in page.items) {
        if (option.id.trim().isEmpty || !identities.add(option.model)) continue;
        if (!names.add(option.name)) ambiguousNames.add(option.name);
        if (directory == Directory.models && option.model == settings.target) {
          options.insert(0, option);
        } else {
          options.add(option);
        }
      }
      if (directory == Directory.reasoning) detail = options.firstOrNull;
      if (next.isNotEmpty) cursors.add(next);
      next =
          cursors.contains(page.next) ||
              (directory == Directory.models &&
                  !settings.canSetModel &&
                  options.isNotEmpty)
          ? ''
          : page.next;
    } catch (_) {
      failed = true;
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  void _choose(SettingOption model, [String effort = '']) {
    if (!mounted ||
        loading ||
        stale ||
        !model.selectable ||
        !options.contains(model))
      return;
    final changeModel = model.model != settings.target;
    if (changeModel && !settings.canSetModel) return;
    if (effort.isNotEmpty &&
        (!settings.canSetEffort || !model.efforts.contains(effort)))
      return;
    final changes = [
      if (changeModel)
        SettingChange(Directory.models, model, settings.modelScope),
      if (effort.isNotEmpty && (changeModel || effort != settings.targetEffort))
        SettingChange(
          Directory.reasoning,
          model,
          settings.reasoningScope,
          effort: effort,
        ),
    ];
    if (changes.isEmpty) return widget.close();
    if (changes.any((change) => change.affectsDefault)) {
      setState(() => confirmation = changes);
    } else {
      widget.apply(changes);
    }
  }

  void _back() {
    if (directory == Directory.reasoning) return widget.close();
    _showLevels(null);
  }

  Widget _model(SettingOption option) {
    final selected = option.model == settings.target;
    final levels =
        option.efforts.isNotEmpty &&
        (settings.canSetEffort || selected && !settings.editable);
    final enabled =
        !loading &&
        option.selectable &&
        (selected ? levels : settings.canSetModel);
    final suffix = !option.selectable
        ? '不可用'
        : selected && settings.pendingModel != null
        ? '下次发送'
        : !selected && option.model == settings.model
        ? '当前'
        : '';
    void pick() => levels ? _showLevels(option) : _choose(option);
    return Focus(
      canRequestFocus: false,
      skipTraversal: true,
      onKeyEvent: (_, event) {
        if (enabled &&
            levels &&
            event is KeyDownEvent &&
            event.logicalKey == LogicalKeyboardKey.arrowRight) {
          pick();
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      },
      child: PanelRow(
        option.name,
        modelOption: true,
        selected: selected,
        description: option.provider,
        leading: providerBadge(context, option.provider),
        forward: enabled && levels,
        suffix: suffix,
        onPressed: enabled ? pick : null,
      ),
    );
  }

  List<Widget> _levels(SettingOption option) {
    final selected = settings.target == option.model;
    return [
      PanelRow(
        option.name,
        leading: const Icon(LucideIcons.arrowLeft, size: 15),
        onPressed: _back,
      ),
      if (!settings.editable) const PanelLabel('回合结束后可切换。'),
      ..._effortRows(option),
      if (option.efforts.isEmpty) const PanelLabel('当前模型未提供可选的思考等级。'),
      if (!selected && settings.canSetModel)
        PanelRow('仅切换模型', onPressed: () => _choose(option)),
    ];
  }

  List<Widget> _effortRows(SettingOption option) => [
    const PanelLabel('思考等级'),
    if (option.model == settings.target &&
        settings.targetEffort.isEmpty &&
        option.defaultLabel == 'default')
      const PanelLabel('当前使用提供商默认值'),
    for (final effort in option.efforts)
      PanelRow(
        effortLabel(effort),
        selected:
            option.model == settings.target &&
            effort ==
                (settings.targetEffort.isEmpty
                    ? option.defaultEffort
                    : settings.targetEffort),
        suffix: effort == option.defaultEffort ? '默认' : '',
        onPressed:
            option.selectable && settings.canSetEffort && !loading && !stale
            ? () => _choose(option, effort)
            : null,
      ),
  ];

  Widget _preset(SettingOption item, bool permission) {
    final pending = permission ? settings.pendingPreset : settings.pendingMode;
    final current = permission ? settings.preset : settings.mode;
    final active = pending.isEmpty ? current : pending;
    final enabled =
        !loading &&
        item.selectable &&
        item.id != active &&
        (permission ? settings.canSetPermission && live : settings.canSetMode);
    final suffix = item.id == pending
        ? '下次发送'
        : item.id == current && (!permission || pending.isNotEmpty)
        ? '当前'
        : !item.selectable
        ? '不可选'
        : '';
    return PanelRow(
      item.name,
      minHeight: permission ? null : 40,
      description: [
        if (ambiguousNames.contains(item.name) && item.id != item.name) item.id,
        if (item.description.isNotEmpty) item.description,
      ].join(' · '),
      suffix: suffix,
      selected: permission ? item.id == current : detail == item,
      onPressed: !enabled
          ? null
          : () {
              if (permission) {
                widget.apply([
                  SettingChange(Directory.permissions, item, 'session'),
                ]);
              } else {
                setState(() => detail = item);
              }
            },
    );
  }

  List<Widget> _content() {
    final changes = confirmation;
    if (changes != null) {
      final target = changes.last;
      return [
        PanelLabel(
          changes.length == 1 && target.directory == Directory.reasoning
              ? '同时更改默认思考等级？'
              : '同时更改默认模型？',
        ),
        PanelLabel(
          '${target.option.name}${target.effort.isNotEmpty ? ' · 思考等级 ${effortLabel(target.effort)}' : ''}。此次调整也会影响该 Agent 的新会话。',
          warn: true,
        ),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          alignment: WrapAlignment.end,
          children: [
            RwButton(
              label: '取消',
              compact: true,
              onPressed: widget.close,
              autofocus: true,
            ),
            RwButton(
              label: '切换并设为默认',
              compact: true,
              primary: true,
              onPressed: () => widget.apply(changes),
            ),
          ],
        ),
      ];
    }
    final model =
        directory == Directory.models || directory == Directory.reasoning;
    if (directory == Directory.reasoning && detail != null)
      return _levels(detail!);
    final permission = directory == Directory.permissions;
    final host = widget.agent.isEmpty ? 'Agent' : widget.agent;
    return [
      if (directory == Directory.modes) ...[
        Row(
          children: [
            const SizedBox(width: 4),
            Expanded(
              child: Text(
                '执行模式',
                style: TextStyle(
                  fontSize: context.rw.bodySize + 1,
                  color: context.rw.text,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            RwIconButton(
              icon: LucideIcons.x,
              tooltip: '关闭执行模式',
              onPressed: widget.close,
            ),
          ],
        ),
        PanelLabel('当前 · ${settings.modeName}'),
        const SizedBox(height: 6),
      ] else
        PanelLabel(
          model
              ? '$host · 模型'
              : [
                  '$host · ${settings.permissionName}',
                  if (options.isNotEmpty) '${options.length} 项',
                ].join(' · '),
        ),
      if (model &&
          settings.canSetModel &&
          settings.modelScope == 'session_and_host_default' &&
          options.any(
            (item) => item.model != settings.target && item.selectable,
          ))
        const PanelLabel('切换后，此 Agent 新建会话也会使用这个模型。', warn: true),
      if (stale)
        const PanelLabel('可用选项已变化，请关闭并重新查看。', warn: true)
      else if (permission && (!live || !settings.canSetPermission))
        const PanelLabel('当前只能查看权限。', warn: true),
      if (model && !settings.editable && detail == null)
        const PanelLabel('回合结束后可切换。'),
      for (final (index, option) in options.indexed) ...[
        if (index > 0) const SizedBox(height: 2),
        model ? _model(option) : _preset(option, permission),
      ],
      if (loading)
        const PanelLabel('正在读取…')
      else if (failed) ...[
        const PanelLabel('暂时无法读取可用选项。', warn: true),
        PanelRow('重试', onPressed: _load),
      ] else if (next.isNotEmpty)
        PanelRow(model ? '加载更多模型' : '加载更多', onPressed: _load)
      else if (options.isEmpty && !stale)
        PanelLabel(
          model
              ? '当前没有可切换的模型。'
              : permission
              ? '没有可切换的权限选项。'
              : '当前没有可用的模式。',
        ),
      if (partial) const PanelLabel('部分提供方的模型未能加载。', warn: true),
      if (directory == Directory.modes) ...[
        const PanelLabel('仅更改当前会话的执行模式。'),
        Wrap(
          alignment: WrapAlignment.end,
          spacing: 6,
          runSpacing: 6,
          children: [
            RwButton(label: '取消', compact: true, onPressed: widget.close),
            RwButton(
              label: '确认切换',
              compact: true,
              primary: true,
              onPressed: detail == null || loading || stale || failed
                  ? null
                  : () => widget.apply([
                      SettingChange(Directory.modes, detail!, 'session'),
                    ]),
            ),
          ],
        ),
      ],
    ];
  }

  @override
  Widget build(BuildContext context) => Focus(
    focusNode: _navigation,
    skipTraversal: true,
    onKeyEvent: (_, event) {
      if (detail != null &&
          directory != Directory.modes &&
          event is KeyDownEvent &&
          event.logicalKey == LogicalKeyboardKey.arrowLeft) {
        _back();
        return KeyEventResult.handled;
      }
      return KeyEventResult.ignored;
    },
    child: _panels(context),
  );

  Widget _panels(BuildContext context) {
    Widget list(List<Widget> entries) => Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: entries,
    );
    final content = list(_content());
    final layout = context
        .dependOnInheritedWidgetOfExactType<ModelPopupLayout>();
    if (layout == null) return content;
    final split =
        directory == Directory.models && detail != null && confirmation == null;
    return layout.panes(content, split ? list(_levels(detail!)) : null);
  }
}

Widget? providerBadge(
  BuildContext context,
  String label, {
  bool toolbar = false,
}) {
  if (!const {
    'codex',
    'claude',
    'claude-code',
    'antigravity',
    'dsh',
    'deepseek',
    'deepseek-harness',
    'pi',
    'hermes',
    'qoder',
    'kimi',
    'cline',
    'minimax',
    'copilot',
    'kilo',
    'opencode',
    'cursor',
    'zcode',
  }.contains(label.toLowerCase()))
    return null;
  return AgentBadge(
    label,
    size: 16,
    avatar: false,
    surface: toolbar ? context.rw.composer : context.rw.l3,
  );
}
