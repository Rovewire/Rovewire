import 'dart:math' as math;

import 'package:flutter/foundation.dart' show listEquals;

import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';
import '../design/components.dart';
import 'actions.dart';
import 'candidates.dart';
import 'catalog.dart';
import 'composer.dart';
import 'composer_data.dart';
import 'editor.dart';
import 'interaction.dart';
import 'interaction_view.dart';
import 'notices.dart';
import 'panels.dart';

class ComposerDock extends StatefulWidget {
  const ComposerDock({super.key, required this.owner, required this.editorKey});
  final ConversationComposer owner;
  final GlobalKey<ComposerEditorState> editorKey;

  @override
  State<ComposerDock> createState() => _ComposerDockState();
}

class _ComposerDockState extends State<ComposerDock> {
  ConversationComposer get owner => widget.owner;
  ComposerData get data => owner.data;
  late List<ComposerAttachment> files;
  final _answers = <String, InteractionDraft>{};
  final _processed = <String>{};
  final _updated = <String>{};
  String? _selected;
  bool _expanded = false,
      _writing = false,
      _attaching = false,
      _uncertain = false;
  String _notice = '';
  String? _confirmedDraft;
  int _edits = 0;
  late String _lastText;

  bool get _ready =>
      owner.connected && !owner.busy && !_writing && !_uncertain && !_attaching;
  bool get _canWrite => _ready && data.writable;
  bool get _hasDraft => owner.controller.text.isNotEmpty || files.isNotEmpty;
  List<String> get _ids => files.map((file) => file.id).toList();

  @override
  void initState() {
    super.initState();
    _lastText = owner.controller.text;
    owner.controller.addListener(_edit);
    files = owner.attachments.map(ComposerAttachment.fromJson).toList();
    _syncRequests();
  }

  @override
  void didUpdateWidget(ComposerDock oldWidget) {
    super.didUpdateWidget(oldWidget);
    final old = oldWidget.owner;
    if (old.controller != owner.controller) {
      old.controller.removeListener(_edit);
      owner.controller.addListener(_edit);
      _lastText = owner.controller.text;
      _edits++;
      _confirmedDraft = null;
    }
    final previous = _ids;
    files = owner.attachments.map(ComposerAttachment.fromJson).toList();
    if (!owner.connected ||
        data.inputScope != old.data.inputScope ||
        !listEquals(previous, _ids))
      _confirmedDraft = null;
    if (data.queueRevision != old.data.queueRevision)
      _updated.removeWhere((tag) => tag.startsWith('item/'));
    if (data.attempt != old.data.attempt ||
        data.turn != old.data.turn ||
        !data.running)
      _updated.remove('stop');
    if (!data.canRelease) _updated.remove('release');
    if (_uncertain &&
        (owner.recoveryRevision != old.recoveryRevision ||
            old.busy && !owner.busy)) {
      _uncertain = false;
      _notice = '';
    }
    _syncRequests();
  }

  void _edit() {
    if (_lastText == owner.controller.text) return;
    _lastText = owner.controller.text;
    _edits++;
    if (_confirmedDraft != null || _notice.isNotEmpty && !_uncertain) {
      setState(() {
        _confirmedDraft = null;
        if (!_uncertain) _notice = '';
      });
    }
  }

  @override
  void dispose() {
    owner.controller.removeListener(_edit);
    super.dispose();
  }

  void _syncRequests() {
    final keys = {
      for (final item in data.requests)
        if (item.answerable) _draftKey(item),
    };
    _answers.removeWhere((key, _) => !keys.contains(key));
    final current = data.requests
        .where((item) => item.identity == _selected)
        .firstOrNull;
    if (current != null) return;
    final wasCollapsed = _selected != null && !_expanded;
    _selected = data.requests.firstOrNull?.identity;
    _expanded =
        _selected != null &&
        !wasCollapsed &&
        !owner.focusNode.hasFocus &&
        !_attaching &&
        _confirmedDraft == null &&
        !data.claimable;
  }

  String _draftKey(InteractionRequest item) =>
      '${item.identity}\n${item.version}';

  void _notify(String text) {
    if (mounted) setState(() => _notice = text);
  }

  Future<void> _attach() async {
    if (!_canWrite || data.running || !data.policy.canAdd) return;
    final origin = owner.focusNode;
    final scope = data.inputScope;
    // A native picker can move the platform's editing target even if the
    // Flutter focus tree still says that the field is active.
    final editing = origin.hasFocus;
    if (editing) origin.unfocus();
    var restore = editing;
    setState(() {
      _attaching = true;
      _confirmedDraft = null;
      _notice = '';
    });
    try {
      final added = await owner.onAttach();
      restore = editing || added.isNotEmpty;
    } catch (error) {
      _notify(error is ClientFailure ? error.message : '暂时无法添加附件，请重新选择。');
    } finally {
      if (mounted) {
        setState(() => _attaching = false);
        if (restore) {
          // Let the attachment strip and the accessibility tree settle before
          // restoring the editing connection. Never steal a different editor.
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (!mounted ||
                owner.focusNode != origin ||
                scope != data.inputScope ||
                !owner.connected ||
                !data.writable ||
                _attaching ||
                !origin.canRequestFocus ||
                origin.context == null ||
                ModalRoute.isCurrentOf(context) == false)
              return;
            final focused = FocusManager.instance.primaryFocus?.context;
            if (focused?.findAncestorWidgetOfExactType<EditableText>() !=
                null) {
              return;
            }
            origin.requestFocus();
          });
        }
      }
    }
  }

  // A synchronous latch closes the pre-frame double-click window. A transport
  // failure of unknown effect stays latched until the owner reconciles it.
  Future<ComposerResult?> _write(
    String op,
    Json payload, {
    bool awaitOwner = false,
  }) async {
    if (!(_canWrite || op == 'fork' && _ready && data.canFork)) return null;
    setState(() {
      _writing = true;
      _notice = '';
      _confirmedDraft = null;
    });
    try {
      final response = await owner.onAction(op, payload);
      if (!mounted) return null;
      final result = ComposerResult.fromResponse(op, response);
      if (result.readback != null && result.readback!.binding != data.binding) {
        throw const ClientFailure('changed', unknown: true);
      }
      // Keep the latch until the parent has published its updated busy flag
      // and snapshot before a dependent setting can be applied.
      if (awaitOwner) await WidgetsBinding.instance.endOfFrame;
      return result;
    } catch (error) {
      if (!mounted) return null;
      _uncertain = error is! ClientFailure || error.unknown;
      _notice = error is ClientFailure && !error.unknown
          ? error.message
          : '操作结果待核对，请勿重复提交。';
      return null;
    } finally {
      if (mounted) setState(() => _writing = false);
    }
  }

  Future<void> _submit(
    bool modified,
    Candidate? claimed, {
    bool confirmed = false,
  }) async {
    if (!_canWrite || composing(owner.controller.value)) return;
    final raw = owner.controller.text;
    final trimmed = raw.trim();
    final edit = _edits;
    final scope = data.inputScope;
    final ids = _ids;
    if (trimmed.isEmpty) {
      if (files.isNotEmpty) _notify('请为附件加一段文字说明。');
      return;
    }
    late ComposerResult? result;
    if (trimmed.startsWith('/')) {
      if (ids.isNotEmpty) return _notify('命令不能带附件，请先移除附件。');
      if (!data.hasCommand) return _notify('当前 Agent 未提供可用的斜杠命令，草稿已保留。');
      final binding = data.binding;
      bool current() =>
          mounted &&
          owner.connected &&
          data.hasCommand &&
          binding == data.binding &&
          scope == data.inputScope &&
          edit == _edits &&
          files.isEmpty;
      Candidate? command = claimed;
      if (command == null) {
        // Pasted input must resolve against the same bound native catalog.
        setState(() => _writing = true);
        try {
          final directory = await loadCommands(
            owner.onAction,
            current: current,
          );
          if (!current()) return;
          command = resolveCommand(trimmed, directory);
        } catch (_) {
          if (current()) _notify('暂时无法读取命令目录，草稿已保留。');
          return;
        } finally {
          if (mounted) setState(() => _writing = false);
        }
      }
      if (command == null || resolveCommand(trimmed, [command]) == null) {
        return _notify('当前 Agent 未提供此命令，草稿已保留。');
      }
      if (!_canWrite || !current()) return;
      result = await _write('command', {
        'commandId': command.id,
        'arguments': trimmed.substring(command.label.length).trim(),
      });
    } else {
      if (data.running && files.isNotEmpty)
        return _notify('追加消息只支持文本，请等待本轮结束或移除附件。');
      final problem = data.policy.errorFor(files);
      if (problem != null) return _notify(problem);
      final mode = modified ? data.modifiedMode : data.sendMode;
      if (mode == null) return _notify('当前无法使用这种发送方式，草稿已保留。');
      if (!data.running && data.queueCount > 0) {
        if (!confirmed) {
          setState(() => _confirmedDraft = raw);
          return;
        }
        if (_confirmedDraft != raw) return;
      } else if (confirmed)
        return;
      result = await _write('submit', data.submit(raw, mode, ids));
    }
    if (mounted &&
        result != null &&
        edit == _edits &&
        owner.controller.text == raw &&
        !composing(owner.controller.value))
      owner.controller.clear();
  }

  Future<void> _select(List<SettingChange> changes) async {
    if (!_canWrite || data.running) return;
    final original = data.settings;
    for (final change in changes) {
      if (!mounted || !data.writable || data.running || !owner.connected)
        return;
      final result = await _write(
        change.directory.name,
        change.payload,
        awaitOwner: change != changes.last,
      );
      if (!mounted || result == null) return;
      final observed = result.readback ?? data;
      if (!observed.settings.observes(change)) {
        _notify('设置尚未确认，请核对当前会话设置。');
        return;
      }
      if (change != changes.last &&
          (!_canWrite ||
              data.running ||
              !observed.settings.canSetEffort ||
              observed.settings.reasoningScope != original.reasoningScope ||
              observed.running ||
              data.settings.revision != original.revision &&
                  data.settings.revision != observed.settings.revision)) {
        _notify('会话状态已变化，未更改思考等级。');
        return;
      }
    }
  }

  Future<void> _control(String tag, String op, Json payload) async {
    if (_updated.contains(tag)) return;
    final original = data;
    final result = await _write(op, payload);
    if (!mounted || result == null) return;
    final current = switch (op) {
      'cancel' =>
        data.running &&
            data.attempt == original.attempt &&
            data.turn == original.turn,
      'queue' => data.queueRevision == original.queueRevision,
      'release' => data.canRelease,
      _ => false,
    };
    if (current) setState(() => _updated.add(tag));
  }

  void _updateQueue(QueueEntry item, String action) {
    if (!data.queue.contains(item) ||
        (action == 'remove' ? !item.remove : !item.guide))
      return;
    _control('item/${item.id}', 'queue', {
      'itemId': item.id,
      'action': action,
      'queueRevision': data.queueRevision,
    });
  }

  VoidCallback? _cancelAction() {
    if (!data.canCancel || _updated.contains('stop')) return null;
    final attempt = data.attempt;
    final turn = data.turn;
    return () {
      if (!mounted ||
          !data.canCancel ||
          data.attempt != attempt ||
          data.turn != turn)
        return;
      _control('stop', 'cancel', {'attemptId': attempt});
    };
  }

  Future<void> _respond(InteractionRequest target, Json answer) async {
    if (!_canWrite ||
        !_expanded ||
        _selected != target.identity ||
        _processed.contains(target.identity) ||
        !data.requests.any(
          (r) =>
              r.identity == target.identity &&
              r.version == target.version &&
              r.answerable,
        ))
      return;
    final result = await _write('respond', target.response(answer));
    if (!mounted || result == null) return;
    setState(() {
      _processed.add(target.identity);
      _answers.remove(_draftKey(target));
      if (_processed.length > 128) _processed.remove(_processed.first);
    });
  }

  List<Widget> _cards(InteractionRequest? current) {
    final t = context.rw;
    return [
      if (!owner.connected)
        const ComposerMessage('连接已断开，重新连接后将核对会话状态。', warning: true),
      if (_notice.isNotEmpty)
        ComposerMessage(
          _notice,
          warning: true,
          onClose: _uncertain ? null : () => _notify(''),
        ),
      if (data.locked)
        NoticeCard(
          '这段对话正在外部应用里进行',
          data.readOnly
              ? '当前会话为只读。'
              : '外部任务结束后即可继续发送，期间可以先写草稿。'
                    '${data.canFork ? '\n可以直接分叉，之后停止原会话也不影响新对话。' : ''}',
          locked: true,
          actions: [
            if (!data.readOnly && owner.onRefresh != null)
              RwButton(
                label: '继续对话',
                compact: true,
                onPressed: _ready ? owner.onRefresh : null,
              ),
            if (data.canFork)
              RwButton(
                label: '分叉',
                compact: true,
                onPressed: _ready ? () => _write('fork', {}) : null,
              ),
          ],
        ),
      if (data.settings.notice.isNotEmpty)
        ComposerMessage(data.settings.notice),
      if (data.canRelease || data.needsPending)
        Wrap(
          spacing: 8,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            if (data.canRelease && data.settings.hasDeferred)
              Text(
                '交回后将取消下次发送的设置',
                style: TextStyle(color: t.secondary, fontSize: t.captionSize),
              ),
            if (data.canRelease)
              RwButton(
                label: '交回原应用',
                compact: true,
                onPressed: _canWrite && !_updated.contains('release')
                    ? () => _control('release', 'release', {})
                    : null,
              ),
            if (data.needsPending)
              RwButton(
                label: !data.canReadPending
                    ? '请在原应用中处理'
                    : data.claimable
                    ? '接手作答'
                    : '查看请求',
                onPressed: _canWrite && data.canReadPending
                    ? () => _write('pending', {})
                    : null,
              ),
          ],
        ),
      if ((!data.readOnly && data.queueUnknown) ||
          data.queue.isNotEmpty ||
          data.expiredCount > 0)
        QueueNotice(
          data: data,
          onUpdate: _updateQueue,
          disabled: (item) =>
              !_canWrite || _updated.contains('item/${item.id}'),
        ),
      if (_confirmedDraft != null)
        NoticeCard(
          '保留之前的排队消息？',
          '还有 ${data.queueCount} 条消息在排队。发送后，这些消息可能会继续按顺序执行。',
          actions: [
            RwButton(
              label: '保留并发送',
              primary: true,
              onPressed: _canWrite
                  ? () => _submit(false, null, confirmed: true)
                  : null,
            ),
            RwButton(
              label: '取消',
              onPressed: () => setState(() => _confirmedDraft = null),
            ),
          ],
        ),
      if (current != null)
        RwAction(
          onPressed: () => setState(() => _expanded = true),
          ripple: false,
          foreground: t.secondary,
          child: Padding(
            padding: const EdgeInsets.all(7),
            child: Row(
              children: [
                const Icon(LucideIcons.messageCircle, size: 16),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '${current.title} · ${current.preview}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: t.uiSize - 1),
                  ),
                ),
                const Icon(LucideIcons.chevronUp, size: 16),
              ],
            ),
          ),
        ),
    ];
  }

  Widget _sheet(InteractionRequest item) {
    final index = data.requests.indexOf(item);
    final key = _draftKey(item);
    final answered = _processed.contains(item.identity);
    return InteractionSheet(
      key: ValueKey(key),
      request: item,
      index: index,
      count: data.requests.length,
      draft: _answers.putIfAbsent(key, () => InteractionDraft(item)),
      write: () {
        setState(() => _expanded = false);
        owner.focusNode.requestFocus();
      },
      step: (direction) =>
          setState(() => _selected = data.requests[index + direction].identity),
      respond: (answer) => _respond(item, answer),
      hasDraft: _hasDraft,
      enabled: _canWrite && !answered,
      status: answered
          ? '已提交，正在核对请求状态。'
          : !owner.connected
          ? '连接已断开，暂时无法提交。'
          : _writing
          ? '正在提交…'
          : _notice,
    );
  }

  @override
  Widget build(BuildContext context) => _dockFrame((context, layout) {
    final t = context.rw;
    final (
      :width,
      :height,
      :gutter,
      :extent,
      :inset,
      :mobile,
      :short,
      :viewHeight,
    ) = layout;
    if (data.historyPreview.isNotEmpty) {
      return Padding(
        padding: EdgeInsets.fromLTRB(gutter, 8, gutter, inset + 8),
        child: data.historyPreview == 'failed'
            ? const ComposerMessage('历史核对失败，请重新打开对话。', warning: true)
            : const ComposerMessage('已显示最近的消息，正在核对完整历史…'),
      );
    }
    final lineHeight =
        MediaQuery.textScalerOf(
          context,
        ).scale(mobile ? math.max(16, t.bodySize) : t.bodySize) *
        1.55;
    final limit = short
        ? math.min(88.0, viewHeight * .25 - 34)
        : math.min(258.0, viewHeight * .24);
    final lines = math.max(
      2,
      (math.min(limit, height - 115) / lineHeight).floor(),
    );
    final current = data.requests
        .where((item) => item.identity == _selected)
        .firstOrNull;
    final cards = _cards(current);
    final Widget dock;
    if (current != null && _expanded) {
      dock = _sheet(current);
    } else {
      final editor = data.readOnly
          ? ReadOnlyStrip(locked: data.locked, extent: extent, inset: inset)
          : ComposerEditor(
              key: widget.editorKey,
              owner: owner,
              files: files,
              short: short,
              extent: extent,
              inset: inset,
              lines: lines,
              margin: math.max(gutter, (width - t.readingWidth) / 2),
              ready: _canWrite,
              attaching: _attaching,
              onAttach: _attach,
              onStop: _cancelAction(),
              send: _submit,
              apply: _select,
            );
      dock = Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (cards.isNotEmpty)
            Flexible(
              child: RwScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final card in cards)
                      Padding(
                        padding: EdgeInsets.only(bottom: short ? 4 : 8),
                        child: card,
                      ),
                  ],
                ),
              ),
            ),
          if (height < 170 || height < 115 + 2 * lineHeight)
            Flexible(flex: 3, child: RwScrollView(reverse: true, child: editor))
          else
            editor,
        ],
      );
    }
    return dock;
  });
}

typedef _DockLayout = ({
  double width,
  double height,
  double gutter,
  double extent,
  double inset,
  bool mobile,
  bool short,
  double viewHeight,
});

Widget _dockFrame(Widget Function(BuildContext, _DockLayout) builder) =>
    LayoutBuilder(
      builder: (context, box) {
        final t = context.rw;
        final screen = MediaQuery.sizeOf(context);
        final viewHeight =
            screen.height - MediaQuery.viewInsetsOf(context).bottom;
        final short = viewHeight <= 520;
        final mobile = screen.width <= 780;
        final width = box.hasBoundedWidth ? box.maxWidth : screen.width;
        final gutter = width < 500
            ? 16.0
            : width < 680
            ? 24.0
            : 36.0;
        final extent = short
            ? 36.0
            : mobile
            ? 40.0
            : 36.0;
        final inset = short ? 5.0 : 8.0;
        final bottom = math.max(
          MediaQuery.paddingOf(context).bottom,
          short
              ? 5.0
              : mobile
              ? 12.0
              : 18.0,
        );
        final top = short ? 2.0 : 4.0;
        final available = math.max(0.0, box.maxHeight - top - bottom);
        final height = math.min(
          available,
          math.max(130.0, viewHeight * (short ? .80 : .70)),
        );
        final dock = builder(context, (
          width: width,
          height: height,
          gutter: gutter,
          extent: extent,
          inset: inset,
          mobile: mobile,
          short: short,
          viewHeight: viewHeight,
        ));
        return Padding(
          padding: EdgeInsets.fromLTRB(gutter, top, gutter, bottom),
          child: Align(
            heightFactor: 1,
            alignment: Alignment.bottomCenter,
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxWidth: t.readingWidth,
                maxHeight: height,
              ),
              child: dock,
            ),
          ),
        );
      },
    );

/// The opening state has no draft, focus, command dispatcher or file grants.
class PendingComposer extends StatelessWidget {
  const PendingComposer({
    super.key,
    required this.readOnly,
    required this.locked,
  });
  final bool readOnly, locked;
  @override
  Widget build(BuildContext context) => _dockFrame((context, layout) {
    final extent = layout.extent, inset = layout.inset;
    final mobile = layout.mobile, short = layout.short;
    if (readOnly)
      return ReadOnlyStrip(locked: locked, extent: extent, inset: inset);
    final t = context.rw;
    final size = mobile ? math.max(16.0, t.bodySize) : t.bodySize;
    return ExcludeSemantics(
      child: Container(
        key: const ValueKey('pending-composer'),
        decoration: composerSurface(context),
        padding: EdgeInsets.fromLTRB(inset, short ? 6 : 12, inset, inset),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Flexible(
              child: Container(
                constraints: BoxConstraints(
                  minHeight: math.max(32, size * 1.8),
                ),
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 1),
                child: Align(
                  alignment: Alignment.centerLeft,
                  heightFactor: 1,
                  child: Text(
                    locked ? '外部占用' : '输入消息',
                    style: TextStyle(
                      fontSize: size,
                      color: t.muted,
                      height: 1.55,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ),
            ),
            SizedBox(height: short ? 3 : 8),
            SizedBox(
              height: extent,
              child: Row(
                children: [
                  SizedBox.square(
                    dimension: extent,
                    child: Icon(
                      LucideIcons.paperclip,
                      color: t.muted,
                      size: 17,
                    ),
                  ),
                  const Spacer(),
                  SizedBox.square(
                    dimension: extent,
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: t.l3,
                      ),
                      child: Icon(
                        LucideIcons.arrowUp,
                        color: t.muted,
                        size: 19,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  });
}
