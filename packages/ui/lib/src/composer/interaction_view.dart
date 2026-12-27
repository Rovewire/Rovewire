import 'dart:math' as math;

import '../core/json.dart';
import '../design/components.dart';
import 'interaction.dart';
import 'panels.dart';

/// A single request is interactive at a time. The owner retains each draft
/// only while its exact request, revision and grant remain present.
class InteractionSheet extends StatefulWidget {
  const InteractionSheet({
    super.key,
    required this.request,
    required this.index,
    required this.count,
    required this.draft,
    required this.write,
    required this.step,
    required this.respond,
    required this.hasDraft,
    required this.enabled,
    required this.status,
  });
  final InteractionRequest request;
  final InteractionDraft draft;
  final int index, count;
  final bool hasDraft, enabled;
  final String status;
  final VoidCallback write;
  final void Function(int) step;
  final void Function(Json answer) respond;
  @override
  State<InteractionSheet> createState() => _InteractionSheetState();
}

class _InteractionSheetState extends State<InteractionSheet> {
  InteractionRequest get item => widget.request;
  InteractionDraft get draft => widget.draft;
  final composing = <AnswerValue>{};
  final scroll = RwScrollController();

  @override
  void dispose() {
    scroll.dispose();
    super.dispose();
  }

  Widget _field(
    AnswerValue value,
    String hint, {
    String? label,
    bool multi = false,
    bool custom = false,
    bool multiple = false,
  }) {
    return _Input(
      key: ObjectKey(value),
      value: value,
      label: label ?? hint,
      hint: hint,
      multi: multi,
      onChange: (text, interim) {
        setState(() {
          if (interim) {
            composing.add(value);
            return;
          }
          composing.remove(value);
          if (custom && value.text != text)
            value.useCustom(text.trim().isNotEmpty, multiple);
          value.text = text;
        });
      },
    );
  }

  Widget _option(AnswerOption option, AnswerValue value, bool multiple) {
    final t = context.rw;
    final checked = value.ids.contains(option.id);
    return Semantics(
      checked: checked,
      inMutuallyExclusiveGroup: !multiple,
      child: RwAction(
        selected: checked,
        ripple: false,
        scale: false,
        onPressed: () => setState(() => value.select(option.id, multiple)),
        child: Padding(
          padding: EdgeInsets.symmetric(
            horizontal: 8,
            vertical: 7 + t.density / 2,
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _Mark(checked, multiple),
              const SizedBox(width: 11),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      option.label,
                      style: TextStyle(fontSize: t.uiSize, height: 1.55),
                    ),
                    if (option.detail.isNotEmpty)
                      Text(
                        option.detail,
                        style: TextStyle(
                          color: t.secondary,
                          fontSize: t.uiSize - 1,
                          height: 1.55,
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _options(
    List<AnswerOption> options,
    AnswerValue value, {
    bool multiple = false,
    String? label,
  }) {
    return Semantics(
      container: true,
      label: label,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final option in options) _option(option, value, multiple),
        ],
      ),
    );
  }

  List<Widget> _question(Question question) {
    final value = draft.field(question.id);
    final custom = _field(
      value,
      question.prompt,
      multi: true,
      custom: true,
      multiple: question.multiple,
    );
    return [
      if (question.header.length > 12 && question.header != question.text)
        _detail(question.header),
      _instruction(question.text),
      if (question.detail.isNotEmpty && question.detail != question.text)
        _detail(question.detail),
      const SizedBox(height: 9),
      _options(
        question.options,
        value,
        multiple: question.multiple,
        label: question.text,
      ),
      if (question.custom)
        if (question.options.isEmpty)
          custom
        else
          Row(
            children: [
              Semantics(
                checked: value.custom,
                label: question.prompt,
                child: RwAction(
                  ripple: false,
                  onPressed: () => setState(
                    () => value.useCustom(!value.custom, question.multiple),
                  ),
                  child: Padding(
                    padding: const EdgeInsets.all(8),
                    child: _Mark(value.custom, question.multiple),
                  ),
                ),
              ),
              Expanded(child: custom),
            ],
          ),
    ];
  }

  Widget _instruction(String text) {
    final t = context.rw;
    final command = item.kind == 'command_approval';
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8),
      child: Text(
        text,
        style: TextStyle(
          fontFamily: command ? t.mono : null,
          fontFamilyFallback: [t.font, ...RwTokens.fallback],
          letterSpacing: 0,
          color: t.text,
          fontSize: command ? t.uiSize : t.bodySize,
          height: command ? 1.65 : 1.55,
          fontWeight: command ? FontWeight.w400 : FontWeight.w600,
        ),
      ),
    );
  }

  Widget _detail(String text) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
    child: Text(
      text,
      style: TextStyle(
        fontSize: context.rw.uiSize - 1,
        color: context.rw.secondary,
        height: 1.55,
      ),
    ),
  );

  List<Widget> _contents() {
    if (!item.answerable) return [_detail('请在原应用中处理此请求。')];
    return [
      for (final (index, text) in item.instructions.indexed)
        if (index == 0 && !item.question) _instruction(text) else _detail(text),
      if (item.question) ..._question(item.questions[draft.page]),
      if (item.kind == 'select') _options(item.options, draft.value),
      if (item.kind == 'input' || item.kind == 'editor')
        _field(draft.value, item.placeholder, multi: item.kind == 'editor'),
      if (item.grants.isNotEmpty) ...[
        const SizedBox(height: 8),
        _options(item.grants, draft.grants, multiple: true, label: '允许的权限'),
      ],
      for (final field in item.fields) ...[
        Row(
          children: [
            Expanded(
              child: _detail(field.label + (field.required ? '' : '  选填')),
            ),
            if (!field.required &&
                !field.multiple &&
                draft.field(field.id).ids.isNotEmpty)
              _Ghost(
                '清除选择',
                () => setState(() => draft.field(field.id).ids.clear()),
              ),
          ],
        ),
        if (field.options.isEmpty)
          _field(draft.field(field.id), field.hint, label: field.label)
        else
          _options(
            field.options,
            draft.field(field.id),
            multiple: field.multiple,
            label: field.label,
          ),
      ],
      if (item.chooseRange) ...[
        if (item.grants.isNotEmpty || item.fields.isNotEmpty)
          Divider(color: context.rw.border, thickness: 1),
        _options(
          item.ranges,
          draft.range,
          multiple: item.ranges.length == 1,
          label: '授权范围',
        ),
      ],
    ];
  }

  Widget _header() {
    final t = context.rw;
    final question = item.answerable && item.question
        ? item.questions[draft.page]
        : null;
    final heading = question == null
        ? item.title
        : question.header.isNotEmpty &&
              question.header.length <= 12 &&
              question.header != question.text
        ? question.header
        : '回答问题';
    final label = [
      heading,
      if (question != null && question.multiple && question.options.isNotEmpty)
        '可多选',
      if (question != null && item.questions.length > 1)
        '${draft.page + 1} / ${item.questions.length} 题',
      if (item.scopeLabel.isNotEmpty && item.answerable) item.scopeLabel,
    ].join('  │  ');
    final header = Row(
      children: [
        Icon(
          item.approval || item.kind == 'confirm'
              ? LucideIcons.shield
              : LucideIcons.messageCircle,
          size: 15,
          color: t.secondary,
        ),
        const SizedBox(width: 7),
        Expanded(
          child: Tooltip(
            message: label,
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: t.secondary, fontSize: t.uiSize - 1),
            ),
          ),
        ),
      ],
    );
    final actions = [
      if (widget.count > 1) ...[
        RwIconButton(
          icon: LucideIcons.chevronLeft,
          tooltip: '上一项请求',
          onPressed: widget.index > 0 ? () => widget.step(-1) : null,
        ),
        Text(
          '${widget.index + 1} / ${widget.count}',
          style: TextStyle(color: t.secondary, fontSize: t.captionSize),
        ),
        RwIconButton(
          icon: LucideIcons.chevronRight,
          tooltip: '下一项请求',
          onPressed: widget.index + 1 < widget.count
              ? () => widget.step(1)
              : null,
        ),
      ],
      _Ghost(widget.hasDraft ? '继续草稿' : '写消息', widget.write, chevron: true),
    ];
    return Padding(
      padding: const EdgeInsets.fromLTRB(18, 7, 9, 1),
      child: LayoutBuilder(
        builder: (context, box) {
          final font = MediaQuery.textScalerOf(context).scale(t.uiSize);
          final needed = widget.count > 1 ? 112 + font * 14 : 58 + font * 8;
          if (box.maxWidth < needed) {
            return Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                header,
                Wrap(
                  alignment: WrapAlignment.end,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: actions,
                ),
              ],
            );
          }
          return Row(
            children: [
              Expanded(child: header),
              ...actions,
            ],
          );
        },
      ),
    );
  }

  void _move(int direction) {
    setState(() => draft.page += direction);
    if (scroll.hasClients) scroll.jumpTo(0);
  }

  Widget _actions() {
    final t = context.rw;
    final choosingNext =
        item.question && draft.page < item.questions.length - 1;
    final canWrite = widget.enabled && composing.isEmpty;
    final ready =
        canWrite &&
        (choosingNext
                ? draft.answer(item.questions[draft.page])
                : draft.primary(item)) !=
            null;
    final choice = item.ranges
        .where((option) => draft.range.ids.contains(option.id))
        .firstOrNull;
    final label = switch (item.kind) {
      'confirm' => '确认',
      'select' => '确认选择',
      'editor' || 'input' => '提交',
      'question' || 'request_user_input' => choosingNext ? '下一题' : '提交回答',
      _ =>
        choice == null
            ? '确认选择'
            : choice.id.startsWith('rule/')
            ? '应用规则'
            : choice.label,
    };
    void submit() {
      if (!widget.enabled || composing.isNotEmpty) return;
      if (choosingNext) {
        _move(1);
        return;
      }
      final answer = draft.primary(item);
      if (answer != null) widget.respond(answer);
    }

    final alternative = [
      if (item.cancel)
        _Ghost(
          '取消请求',
          canWrite ? () => widget.respond({'decision': 'cancel'}) : null,
        ),
      if (item.decline || item.kind == 'confirm')
        _Ghost(
          '拒绝',
          canWrite
              ? () => widget.respond(
                  item.kind == 'confirm'
                      ? {'value': false}
                      : {'decision': 'decline'},
                )
              : null,
        ),
    ];
    final main = [
      if (item.question && draft.page > 0)
        _Ghost('上一题', canWrite ? () => _move(-1) : null),
      if (!item.approval || item.ranges.isNotEmpty)
        RwAction(
          onPressed: ready ? submit : null,
          background: ready ? t.accent : t.active,
          foreground: t.accentInk,
          radius: RwTokens.medium,
          child: Container(
            constraints: BoxConstraints(
              minWidth: 86,
              minHeight: 36 + t.density,
            ),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
            child: Center(
              widthFactor: 1,
              heightFactor: 1,
              child: Text(
                label,
                style: TextStyle(
                  fontSize: t.uiSize,
                  fontWeight: FontWeight.w600,
                  height: 1.45,
                ),
              ),
            ),
          ),
        ),
    ];
    return Container(
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: t.border)),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      child: LayoutBuilder(
        builder: (context, box) {
          final scaled = MediaQuery.textScalerOf(context).scale(t.uiSize);
          if (box.maxWidth <
              (alternative.length + main.length) * scaled * 6.5) {
            return Wrap(
              alignment: WrapAlignment.end,
              spacing: 4,
              runSpacing: 4,
              children: [...alternative, ...main],
            );
          }
          return Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Flexible(child: Wrap(spacing: 3, children: alternative)),
              Flexible(
                child: Wrap(
                  spacing: 6,
                  alignment: WrapAlignment.end,
                  children: main,
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ComposerReveal(
    sheet: true,
    child: Semantics(
      container: true,
      label: item.title,
      child: Container(
        decoration: composerSurface(context),
        clipBehavior: Clip.antiAlias,
        child: LayoutBuilder(
          builder: (context, box) {
            final body = ExcludeFocus(
              excluding: !widget.enabled,
              child: AbsorbPointer(
                absorbing: !widget.enabled,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(10, 4, 10, 13),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    mainAxisSize: MainAxisSize.min,
                    children: _contents(),
                  ),
                ),
              ),
            );
            final footer = [
              if (widget.status.isNotEmpty)
                ComposerMessage(widget.status, warning: true),
              if (item.answerable) _actions(),
            ];
            if (box.maxHeight <
                    (widget.status.isNotEmpty || widget.count > 1
                        ? 265
                        : 180) ||
                MediaQuery.textScalerOf(context).scale(15) > 24) {
              return SingleChildScrollView(
                primary: false,
                controller: scroll,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [_header(), body, ...footer],
                ),
              );
            }
            return Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _header(),
                Flexible(
                  child: SingleChildScrollView(
                    primary: false,
                    controller: scroll,
                    child: body,
                  ),
                ),
                ...footer,
              ],
            );
          },
        ),
      ),
    ),
  );
}

class _Ghost extends StatelessWidget {
  const _Ghost(this.label, this.press, {this.chevron = false});
  final String label;
  final VoidCallback? press;
  final bool chevron;
  @override
  Widget build(BuildContext context) => RwAction(
    onPressed: press,
    ripple: false,
    foreground: chevron ? context.rw.secondary : context.rw.text,
    child: Container(
      constraints: const BoxConstraints(minHeight: 32),
      padding: EdgeInsets.symmetric(horizontal: chevron ? 7 : 13, vertical: 4),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            child: Text(
              label,
              style: TextStyle(fontSize: context.rw.uiSize - (chevron ? 1 : 0)),
            ),
          ),
          if (chevron) const Icon(LucideIcons.chevronDown, size: 14),
        ],
      ),
    ),
  );
}

class _Mark extends StatelessWidget {
  const _Mark(this.checked, this.multiple);
  final bool checked, multiple;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Container(
      margin: EdgeInsets.only(top: math.max(0, (t.uiSize * 1.55 - 17) / 2)),
      width: 17,
      height: 17,
      decoration: BoxDecoration(
        color: checked ? t.accent : null,
        borderRadius: BorderRadius.circular(multiple ? 5 : 9),
        border: Border.all(color: checked ? t.accent : t.secondary, width: 1.3),
      ),
      child: checked
          ? Icon(LucideIcons.check, size: 13, color: t.accentInk)
          : null,
    );
  }
}

class _Input extends StatefulWidget {
  const _Input({
    super.key,
    required this.value,
    required this.label,
    required this.hint,
    required this.multi,
    required this.onChange,
  });
  final AnswerValue value;
  final String label, hint;
  final bool multi;
  final void Function(String, bool) onChange;
  @override
  State<_Input> createState() => _InputState();
}

class _InputState extends State<_Input> {
  late final controller = TextEditingController(text: widget.value.text)
    ..addListener(_edit);
  void _edit() {
    final value = controller.value;
    final composing =
        value.isComposingRangeValid && !value.composing.isCollapsed;
    widget.onChange(value.text, composing);
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
    child: Container(
      padding: const EdgeInsets.only(bottom: 5),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: context.rw.border2)),
      ),
      child: composerField(
        context,
        controller: controller,
        label: widget.label,
        hint: widget.hint,
        maxLines: widget.multi ? 6 : 1,
      ),
    ),
  );
}
