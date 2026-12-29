import 'dart:math' as math;

import 'package:flutter/services.dart'
    show
        HardwareKeyboard,
        KeyEvent,
        KeyRepeatEvent,
        KeyUpEvent,
        LogicalKeyboardKey;

import '../design/components.dart';
import 'actions.dart';
import 'candidates.dart';
import 'catalog.dart';
import 'command_menu.dart';
import 'composer.dart';
import 'composer_data.dart' show sendLabel;
import 'directory_panel.dart';
import 'panels.dart';
import 'toolbar.dart';

bool composing(TextEditingValue value) =>
    value.isComposingRangeValid && !value.composing.isCollapsed;

class ComposerEditor extends StatefulWidget {
  const ComposerEditor({
    super.key,
    required this.owner,
    required this.files,
    required this.short,
    required this.extent,
    required this.inset,
    required this.lines,
    required this.margin,
    required this.ready,
    required this.attaching,
    required this.onAttach,
    required this.onStop,
    required this.send,
    required this.apply,
  });
  final ConversationComposer owner;
  final List<ComposerAttachment> files;
  final double extent, inset, margin;
  final int lines;
  final bool short, ready, attaching;
  final VoidCallback onAttach;
  final VoidCallback? onStop;
  final void Function(bool modified, Candidate? command) send;
  final void Function(List<SettingChange>) apply;

  @override
  ComposerEditorState createState() => ComposerEditorState();
}

class ComposerEditorState extends State<ComposerEditor> {
  final _activeRow = GlobalKey();
  final _arguments = TextEditingController();
  ConversationComposer get owner => widget.owner;
  TextEditingController get editor =>
      _command == null ? owner.controller : _arguments;
  PopupKind? menu;
  Candidate? _selectedCommand;
  String? get _command => _selectedCommand?.commandName;
  Object? _commandScope;
  Future<List<Candidate>>? _commands;
  bool _mirroring = false;
  Completion? _trigger;
  List<Candidate> items = const [];
  int _selected = 0;
  String _note = '';
  bool _searching = false;
  bool _pointerFocus = false;
  bool _dismissed = false;
  Object? _effortKey;
  int _effortRequest = 0;
  String _defaultEffort = '';

  // Query only a selected model whose live snapshot omits the effort.
  // An old response must never label the next binding or an unconfirmed choice.
  void _syncEffort() {
    final data = owner.data, s = data.settings;
    final key = s.effortLookup
        ? (data.binding, s.model, s.modelRevision)
        : null;
    if (key == _effortKey) return;
    _effortKey = key;
    _defaultEffort = '';
    final request = ++_effortRequest;
    if (key == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted || request != _effortRequest) return;
      try {
        final response = await owner.onAction('reasoning', {
          'action': 'catalog',
        });
        if (!mounted || request != _effortRequest) return;
        final page = CatalogPage.fromResponse(Directory.reasoning, response, s);
        if (!page.changed && page.items.single.defaultLabel.isNotEmpty) {
          setState(() => _defaultEffort = page.items.single.defaultLabel);
        }
      } catch (_) {
        // An unavailable catalog cannot establish the model's default.
      }
    });
  }

  @override
  void initState() {
    super.initState();
    owner.controller.addListener(_changed);
    owner.focusNode.addListener(_focus);
    _arguments.addListener(_mirrorArguments);
    _syncEffort();
  }

  @override
  void didUpdateWidget(ComposerEditor oldWidget) {
    super.didUpdateWidget(oldWidget);
    final old = oldWidget.owner;
    if (old.controller != owner.controller) {
      old.controller.removeListener(_changed);
      owner.controller.addListener(_changed);
      _selectedCommand = null;
      _reset();
    }
    if (old.focusNode != owner.focusNode) {
      old.focusNode.removeListener(_focus);
      owner.focusNode.addListener(_focus);
      _reset();
    }
    final changed =
        old.data.binding != owner.data.binding ||
        old.data.inputScope != owner.data.inputScope;
    if (!widget.ready || changed) _reset();
    if (changed || !owner.data.hasCommand) _selectedCommand = null;
    _syncEffort();
  }

  @override
  void dispose() {
    owner.controller.removeListener(_changed);
    owner.focusNode.removeListener(_focus);
    _arguments.dispose();
    super.dispose();
  }

  void _focus() {
    if (!mounted) return;
    setState(() {
      if (!owner.focusNode.hasFocus) {
        _pointerFocus = false;
        if (menu == PopupKind.candidates) _reset();
      }
    });
  }

  // Keep the complete command in the shared draft. Arguments alone must
  // never be restored as a normal message after reopening this session.
  void _mirrorArguments() {
    final id = _command;
    if (id == null || _mirroring) return;
    _mirroring = true;
    final value = _arguments.value;
    final prefix = '/$id ';
    final shift = prefix.length;
    owner.controller.value = TextEditingValue(
      text: prefix + value.text,
      selection: value.selection.isValid
          ? value.selection.copyWith(
              baseOffset: value.selection.baseOffset + shift,
              extentOffset: value.selection.extentOffset + shift,
            )
          : value.selection,
      composing: value.composing.isValid
          ? TextRange(
              start: value.composing.start + shift,
              end: value.composing.end + shift,
            )
          : TextRange.empty,
    );
    _mirroring = false;
    setState(() {});
  }

  void _reset({bool keepCommands = false}) {
    if (!keepCommands) {
      _commandScope = null;
      _commands = null;
    }
    _dismissed = false;
    menu = null;
    _trigger = null;
    items = const [];
    _selected = 0;
    _note = '';
    _searching = false;
  }

  void close() {
    if (mounted && menu != null) {
      setState(() {
        _reset();
        _dismissed = true;
      });
    }
  }

  void _changed() {
    if (_mirroring || !mounted) return;
    if (_command != null &&
        (!owner.controller.text.startsWith('/$_command ') ||
            commandArgument(_command!, owner.controller.text) !=
                _arguments.text))
      _selectedCommand = null;
    final value = editor.value;
    final trigger =
        widget.ready &&
            owner.focusNode.hasFocus &&
            !composing(value) &&
            _command == null &&
            value.selection.isCollapsed
        ? Completion.match(value.text, value.selection.extentOffset)
        : null;
    setState(() => _reset(keepCommands: trigger?.command == true));
    if (trigger == null) return;
    final kinds = owner.data.candidateKinds;
    if (!trigger.command &&
        !kinds.contains(CandidateKind.file) &&
        !kinds.contains(CandidateKind.session))
      return;
    _trigger = trigger;
    _searching = true;
    menu = PopupKind.candidates;
    _note = '正在查找…';
    Future<CandidateResult> fetch() async {
      if (!trigger.command)
        return lookupReferences(trigger, kinds, owner.onAction);
      if (!owner.data.hasCommand) {
        return (items: const <Candidate>[], note: '当前 Agent 未提供斜杠命令目录。');
      }
      // Keep a single in-flight read through rapid typing. Dismissal,
      // rebinding, permission changes or a new slash invalidate this scope.
      final token = _commandScope ??= Object();
      try {
        final directory = await (_commands ??= loadCommands(
          owner.onAction,
          current: () => mounted && _commandScope == token,
        ));
        return filterCommands(directory, trigger.query);
      } catch (_) {
        if (mounted && _commandScope == token) _commands = null;
        return (items: const <Candidate>[], note: '命令目录暂时不可用，请重新输入 /。');
      }
    }

    fetch().then((result) {
      if (!mounted ||
          _trigger != trigger ||
          editor.value != value ||
          !owner.focusNode.hasFocus ||
          !widget.ready)
        return;
      setState(() {
        items = result.items;
        _note = result.note;
        _searching = false;
      });
    });
  }

  void _pick(Candidate item) {
    final trigger = _trigger;
    if (!widget.ready ||
        trigger == null ||
        !items.contains(item) ||
        composing(editor.value) ||
        editor.text != trigger.text ||
        editor.selection.extentOffset != trigger.end)
      return;
    close();
    final result = trigger.insert(item);
    if (item.kind == CandidateKind.command) {
      _arguments.value = const TextEditingValue(
        selection: TextSelection.collapsed(offset: 0),
      );
      _selectedCommand = item;
    }
    owner.controller.value = TextEditingValue(
      text: result.text,
      selection: TextSelection.collapsed(offset: result.cursor),
    );
    owner.focusNode.requestFocus();
  }

  void _send(bool modified) {
    if (!widget.ready || composing(editor.value) || _searching) return;
    close();
    widget.send(modified, _selectedCommand);
  }

  KeyEventResult _key(FocusNode node, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final key = event.logicalKey;
    final enter =
        key == LogicalKeyboardKey.enter ||
        key == LogicalKeyboardKey.numpadEnter;
    final tab = key == LogicalKeyboardKey.tab;
    final keyboard = HardwareKeyboard.instance;
    final modified = keyboard.isControlPressed || keyboard.isMetaPressed;
    if (composing(editor.value)) return KeyEventResult.skipRemainingHandlers;
    if (key == LogicalKeyboardKey.escape && menu != null) {
      close();
      return KeyEventResult.handled;
    }
    if (tab && keyboard.isShiftPressed) {
      close();
      return KeyEventResult.ignored;
    }
    if (enter && keyboard.isShiftPressed) {
      final value = editor.value;
      if (!owner.connected || !value.selection.isValid)
        return KeyEventResult.ignored;
      editor.value = value
          .replaced(value.selection, '\n')
          .copyWith(
            selection: TextSelection.collapsed(
              offset: value.selection.start + 1,
            ),
            composing: TextRange.empty,
          );
      return KeyEventResult.handled;
    }
    if ((enter || tab) && (_searching || event is KeyRepeatEvent))
      return KeyEventResult.handled;
    if (menu == PopupKind.candidates && items.isNotEmpty) {
      if (key == LogicalKeyboardKey.arrowUp ||
          key == LogicalKeyboardKey.arrowDown) {
        setState(
          () => _selected =
              (_selected + (key == LogicalKeyboardKey.arrowDown ? 1 : -1)) %
              items.length,
        );
        WidgetsBinding.instance.addPostFrameCallback((_) {
          final active = _activeRow.currentContext;
          if (active != null) Scrollable.ensureVisible(active, alignment: .5);
        });
        return KeyEventResult.handled;
      }
      if (tab || enter && !modified) {
        _pick(items[_selected]);
        return KeyEventResult.handled;
      }
    }
    if (enter) {
      _send(modified);
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  bool openModelPicker() {
    if (!mounted ||
        !widget.ready ||
        !owner.data.canSwitchModel ||
        composing(editor.value) ||
        menu == PopupKind.modes)
      return false;
    if (menu != PopupKind.models) _toggle(PopupKind.models);
    return menu == PopupKind.models;
  }

  void _toggle(PopupKind kind) {
    if (!widget.ready || composing(editor.value)) return;
    if (kind == menu) return close();
    setState(() {
      _reset();
      menu = kind;
    });
  }

  Widget? _panel() {
    final data = owner.data;
    switch (menu) {
      case null:
        return null;
      case PopupKind.candidates:
        if (_trigger?.command == true && items.isNotEmpty) {
          return CommandMenu(
            key: ValueKey(_trigger!.query),
            agent: owner.agentLabel,
            items: items,
            selected: _selected,
            onPick: _pick,
          );
        }
        return RwScrollView(
          child: Semantics(
            container: true,
            label: '候选菜单',
            liveRegion: true,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [
                if (_note.isNotEmpty) PanelLabel(_note),
                for (final (i, item) in items.indexed) ...[
                  if (i == 0 || items[i - 1].kind != item.kind)
                    PanelLabel(item.kind.title),
                  PanelRow(
                    item.label,
                    key: i == _selected ? _activeRow : null,
                    selected: i == _selected,
                    suffix: item.description,
                    mono: true,
                    onPressed: () => _pick(item),
                  ),
                ],
              ],
            ),
          ),
        );
      case PopupKind.send:
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (data.sendMode ?? data.offeredMode case final mode?)
              PanelRow(
                sendLabel(mode),
                suffix: 'Enter',
                onPressed: data.sendMode == null ? null : () => _send(false),
              ),
            if (data.offeredAlternate case final alt?)
              PanelRow(
                sendLabel(alt),
                suffix: 'Ctrl + Enter',
                onPressed: data.modifiedMode == null ? null : () => _send(true),
              ),
          ],
        );
      default:
        final directory = switch (menu) {
          PopupKind.permissions => Directory.permissions,
          PopupKind.modes => Directory.modes,
          _ =>
            !data.settings.canSetModel && data.settings.canSetEffort
                ? Directory.reasoning
                : Directory.models,
        };
        return DirectoryPanel(
          key: ValueKey((directory, data.settings.revision)),
          directory: directory,
          settings: data.settings,
          agent: owner.agentLabel,
          read: owner.onAction,
          close: close,
          apply: (changes) {
            if (!mounted ||
                menu == null ||
                !widget.ready ||
                owner.data.settings.revision != data.settings.revision)
              return;
            close();
            widget.apply(changes);
          },
        );
    }
  }

  Widget _chips() {
    final t = context.rw;
    Widget chip(
      String name,
      String tooltip,
      VoidCallback? remove, {
      String size = '',
      VoidCallback? open,
    }) {
      final info = Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (size.isNotEmpty) ...[
            Icon(LucideIcons.file, size: 15, color: t.secondary),
            const SizedBox(width: 5),
          ],
          Flexible(
            child: Text(
              name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: t.uiSize, color: t.text),
            ),
          ),
          if (size.isNotEmpty) ...[
            const SizedBox(width: 5),
            Text(
              size,
              style: TextStyle(fontSize: t.captionSize, color: t.secondary),
            ),
          ],
        ],
      );
      return Container(
        constraints: const BoxConstraints(maxWidth: 290),
        margin: const EdgeInsets.only(right: 6),
        padding: const EdgeInsets.only(left: 9),
        decoration: BoxDecoration(
          color: size.isEmpty ? t.accentSoft : t.l2,
          borderRadius: BorderRadius.circular(RwTokens.small),
          border: Border.all(color: t.border),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Tooltip(
                message: name,
                child: open != null
                    ? RwAction(onPressed: open, child: info)
                    : info,
              ),
            ),
            RwIconButton(
              icon: LucideIcons.x,
              tooltip: tooltip,
              size: 12,
              extent: 27,
              onPressed: remove,
            ),
          ],
        ),
      );
    }

    return RwScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: [
          if (_command != null)
            chip(
              '/$_command',
              '取消命令',
              !widget.ready
                  ? null
                  : () {
                      final text = _arguments.text;
                      setState(() => _selectedCommand = null);
                      owner.controller.value = TextEditingValue(
                        text: text,
                        selection: TextSelection.collapsed(offset: text.length),
                      );
                      owner.focusNode.requestFocus();
                    },
            ),
          for (final (index, file) in widget.files.indexed)
            chip(
              file.name,
              '移除 ${file.name}',
              !widget.ready ? null : () => owner.onRemoveAttachment(index),
              size: file.size,
              open: !file.available || owner.onOpenAttachment == null
                  ? null
                  : () => owner.onOpenAttachment!(index),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final hint = _command == null
        ? owner.data.hint
        : '输入 /$_command 的参数（可选），按 Enter 执行…';
    final size = MediaQuery.sizeOf(context).width <= 780
        ? math.max(16.0, t.bodySize)
        : t.bodySize;
    final gap = widget.short ? 3.0 : 8.0;
    final padding = widget.inset;
    return ComposerAnchor(
      kind: menu,
      animateExit: _dismissed && widget.ready,
      margin: widget.margin,
      close: close,
      extent: widget.extent,
      inset: padding,
      panel: _panel(),
      child: Container(
        key: const ValueKey('composer-box'),
        decoration: composerSurface(
          context,
          focus: owner.focusNode.hasFocus && !_pointerFocus,
        ),
        padding: EdgeInsets.fromLTRB(
          padding,
          widget.short ? 6 : 12,
          padding,
          padding,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (_command != null || widget.files.isNotEmpty) ...[
              _chips(),
              SizedBox(height: gap),
            ],
            Focus(
              key: const ValueKey('draft-focus'),
              canRequestFocus: false,
              skipTraversal: true,
              onKeyEvent: _key,
              child: Listener(
                onPointerDown: (_) => _pointerFocus = true,
                child: Container(
                  constraints: BoxConstraints(
                    minHeight: math.max(32, size * 1.8),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 1,
                  ),
                  child: composerField(
                    context,
                    controller: editor,
                    focusNode: owner.focusNode,
                    label: '输入消息',
                    hint: hint,
                    readOnly: !owner.connected,
                    size: size,
                    maxLines: widget.lines,
                    onTap: () {
                      if (menu != PopupKind.candidates) _changed();
                    },
                  ),
                ),
              ),
            ),
            SizedBox(height: gap),
            ComposerBar(
              data: owner.data,
              defaultEffort: _defaultEffort,
              extent: widget.extent,
              ready: widget.ready && !composing(editor.value),
              hasText: editor.text.trim().isNotEmpty || _command != null,
              command: _command != null,
              open: menu,
              onMenu: _toggle,
              onAttach: widget.onAttach,
              onSend: _send,
              onStop: widget.onStop,
              attaching: widget.attaching,
            ),
          ],
        ),
      ),
    );
  }
}
