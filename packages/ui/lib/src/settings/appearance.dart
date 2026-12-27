import 'dart:convert';
import 'dart:math' as math;
import 'package:flutter/services.dart' show KeyDownEvent, LogicalKeyboardKey;

import '../core/json.dart';
import '../design/components.dart';
import 'appearance_data.dart';
import 'controls.dart';
import 'pages.dart';
import 'settings_data.dart';

class AppearancePane extends StatefulWidget {
  const AppearancePane({
    super.key,
    required this.data,
    required this.page,
    required this.anchor,
    required this.save,
    required this.saving,
    this.active = true,
    this.onImport,
    this.onExport,
  });
  final SettingsData data;
  final SettingsPageInfo page;
  final Widget Function(SettingSpec, Widget) anchor;
  final Future<bool> Function(Json) save;
  final bool saving, active;
  final Future<String?> Function()? onImport;
  final Future<void> Function(String)? onExport;
  @override
  State<AppearancePane> createState() => _AppearancePaneState();
}

class _AppearancePaneState extends State<AppearancePane> {
  ThemeProfile get theme => widget.data.theme;
  final _prompt = SettingsPrompt();
  String _message = '', _at = '';
  bool _error = false;
  int _edit = 0;

  @override
  void didUpdateWidget(AppearancePane oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.active && !widget.active) _edit++;
  }

  bool get dark =>
      theme.mode == 'dark' ||
      theme.mode == 'system' &&
          MediaQuery.platformBrightnessOf(context) == Brightness.dark;
  String get scheme => dark ? 'dark' : 'light';
  bool get systemReduced =>
      MediaQuery.disableAnimationsOf(context) ||
      MediaQuery.accessibleNavigationOf(context);
  @override
  void dispose() {
    _prompt.dismiss();
    super.dispose();
  }

  void _notice(String id, String text, {bool error = false}) {
    if (mounted)
      setState(() {
        _message = text;
        _at = id;
        _error = error;
      });
  }

  Future<bool> _save(Json patch, [String at = '', String message = '']) async {
    if (widget.saving) return false;
    final ticket = ++_edit;
    _notice('', '');
    final saved = await widget.save(patch);
    if (mounted && ticket == _edit && saved && message.isNotEmpty)
      _notice(at, message);
    return saved;
  }

  Future<void> _import() async {
    final ticket = ++_edit;
    final initial = theme.encode();
    _notice('transfer', '正在读取主题…');
    try {
      final source = widget.onImport == null
          ? await _prompt.show<String>(
              context,
              '导入主题',
              (_) => const _ThemeText(),
            )
          : await widget.onImport!();
      if (!mounted || ticket != _edit) return;
      if (source == null || theme.encode() != initial) {
        _notice('', '');
        return;
      }
      if (source.length > ThemeProfile.maxBytes ||
          utf8.encode(source).length > ThemeProfile.maxBytes) {
        _notice('transfer', '主题文件过大，请选择 16 KB 以内的 JSON 文件。', error: true);
        return;
      }
      final profile = ThemeProfile.decode(source);
      if (profile == null) {
        _notice('transfer', '无法识别主题，请选择从 Rovewire 导出的 JSON 文件。', error: true);
      } else {
        await _save(profile.patch, 'transfer', '主题已导入。');
      }
    } catch (_) {
      if (ticket == _edit) _notice('transfer', '无法读取文件，请重新选择。', error: true);
    }
  }

  Future<void> _export() async {
    final json = theme.encode();
    try {
      if (widget.onExport != null) {
        await widget.onExport!(json);
      } else {
        await _prompt.show<void>(
          context,
          '导出主题',
          (_) => _ThemeText(value: json),
        );
      }
    } catch (_) {
      _notice('transfer', '无法导出主题，请重试。', error: true);
    }
  }

  Widget _control(SettingSpec row) {
    final id = row.id, busy = widget.saving;
    final data = widget.data;
    RwButton button(String text, VoidCallback? action) =>
        RwButton(label: text, onPressed: busy ? null : action);
    Widget buttons(List<Widget> items) => Wrap(
      spacing: 8,
      runSpacing: 6,
      alignment: WrapAlignment.end,
      children: items,
    );
    switch (id) {
      case 'mode':
        return ColorModeControl(
          mode: theme.mode,
          onChanged: busy ? null : (mode) => _save({'mode': mode}),
        );
      case 'preset':
        return _presets();
      case 'zoom':
        final current = (data.zoom * 100).round();
        return Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            RwIconButton(
              icon: LucideIcons.minus,
              tooltip: '缩小',
              onPressed: busy || current <= 80
                  ? null
                  : () => _save({'zoom': math.max(80, current - 10) / 100}),
            ),
            Tooltip(
              message: '恢复默认缩放',
              child: QuietButton(
                '$current%',
                busy ? null : () => _save({'zoom': 1.0}),
              ),
            ),
            RwIconButton(
              icon: LucideIcons.plus,
              tooltip: '放大',
              onPressed: busy || current >= 150
                  ? null
                  : () => _save({'zoom': math.min(150, current + 10) / 100}),
            ),
          ],
        );
      case 'reduced':
        return Tick(
          label: row.label,
          selected: theme.reduced || systemReduced,
          switchStyle: true,
          onTap: busy || systemReduced
              ? null
              : () => _save(theme.change(id, !theme.reduced)),
        );
      case 'snapshot':
        return buttons([
          button(
            '恢复',
            data.savedTheme == null
                ? null
                : () => _save(data.savedTheme!.patch, id, '已恢复保存的主题。'),
          ),
          button(
            '保存',
            () => _save({'savedTheme': theme.snapshot}, id, '主题已保存在这台设备上。'),
          ),
        ]);
      case 'transfer':
        return buttons([button('导入', _import), button('导出', _export)]);
      case 'reset':
        return button(
          '恢复默认',
          () => _save(const ThemeProfile.defaults().patch, id, '已恢复默认外观。'),
        );
      default:
        return Choice(
          row.label,
          themeChoices[id]!,
          theme.appearance[id] as Object,
          busy || id == 'motion' && (theme.reduced || systemReduced)
              ? null
              : (value) => _save(theme.change(id, value)),
        );
    }
  }

  Widget _row(SettingSpec row) {
    final note = row.id == 'reduced' && systemReduced
        ? '系统已启用减少动态效果。'
        : row.note;
    final hasFeedback = _message.isNotEmpty && _at == row.id;
    return widget.anchor(
      row,
      SettingRow(
        row.label,
        note,
        _control(row),
        stack: row.id == 'preset',
        narrowStack: row.id == 'mode',
        extra: hasFeedback ? Detail(_message, error: _error, live: true) : null,
      ),
    );
  }

  Widget _presets() {
    final t = context.rw;
    return LayoutBuilder(
      builder: (context, b) {
        final count = b.maxWidth >= 680
            ? 6
            : b.maxWidth >= 270
            ? 3
            : 2;
        final width = (b.maxWidth - 12 * (count - 1)) / count;
        return Wrap(
          spacing: 12,
          runSpacing: 12,
          children: [
            for (final entry in themePresets.entries)
              Builder(
                builder: (context) {
                  final selected = entry.key == theme.preset;
                  final sample = selected
                      ? t
                      : RwTokens(
                          dark: dark,
                          highContrast: t.highContrast,
                          appearance: {'preset': entry.key},
                        );
                  return SizedBox(
                    width: width,
                    child: RwAction(
                      radius: 12,
                      ripple: false,
                      background: Colors.transparent,
                      hoverColor: Colors.transparent,
                      selected: selected,
                      foreground: selected ? t.accentBright : t.secondary,
                      onPressed: widget.saving
                          ? null
                          : () {
                              if (!selected)
                                _save(theme.change('preset', entry.key));
                            },
                      child: Column(
                        children: [
                          Container(
                            height: (count == 6 ? 60 : 50) + t.density,
                            alignment: Alignment.center,
                            decoration: BoxDecoration(
                              color: sample.l0,
                              borderRadius: BorderRadius.circular(12),
                              border: Border.all(
                                color: selected ? t.accentBright : t.border2,
                                width: selected ? 2 : 1,
                              ),
                            ),
                            child: ExcludeSemantics(
                              child: FittedBox(
                                fit: BoxFit.scaleDown,
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    RovewireMark(
                                      width: 22,
                                      color: sample.accent,
                                    ),
                                    const SizedBox(width: 8),
                                    Text(
                                      'Aa',
                                      style: settingsText(
                                        context,
                                        color: sample.text,
                                        weight: FontWeight.w600,
                                        size: t.bodySize + 1,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            entry.value,
                            style: TextStyle(fontSize: t.uiSize - 1),
                            textAlign: TextAlign.center,
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
          ],
        );
      },
    );
  }

  Widget _colors(String title, List<SettingSpec> rows) {
    final t = context.rw;
    final mode = scheme;
    final colors = theme.colors(mode);
    final base = RwTokens(dark: dark, appearance: {'preset': theme.preset});
    final defaults = {
      'background': base.l0,
      'foreground': base.text,
      'accent': base.accent,
    };
    final resolved = {
      'background': t.l0,
      'foreground': t.text,
      'accent': t.accent,
    };
    String value(String key) =>
        string(colors[key], _hex(defaults[key]!)).toLowerCase();
    final adjusted = rows
        .where((row) => value(row.id) != _hex(resolved[row.id]!))
        .map((s) => s.label);
    return Section(
      '$title  ${colorModes[mode]}',
      [
        LayoutBuilder(
          builder: (context, b) {
            final horizontal =
                b.maxWidth >= 680 &&
                MediaQuery.textScalerOf(context).scale(t.uiSize) < 18;
            final fields = [
              for (final row in rows)
                widget.anchor(
                  row,
                  SettingRow(
                    row.label,
                    '',
                    _ColorField(
                      key: ValueKey('$mode-${row.id}'),
                      label: row.label,
                      value: value(row.id),
                      enabled: !widget.saving,
                      onEdit: () {
                        _edit++;
                        if (_at == 'transfer') _notice('', '');
                      },
                      onChanged: (next) =>
                          _save(theme.change(mode, {...colors, row.id: next})),
                    ),
                    dense: true,
                  ),
                ),
            ];
            if (!horizontal) return Column(children: fields);
            return Row(
              children: [
                for (final (i, child) in fields.indexed)
                  Expanded(
                    child: Padding(
                      padding: EdgeInsets.only(right: i == 2 ? 0 : 28),
                      child: child,
                    ),
                  ),
              ],
            );
          },
        ),
        if (adjusted.isNotEmpty)
          Detail('为了保持清晰，已自动调整${adjusted.join('、')}的显示颜色。', live: true),
      ],
      trailing: QuietButton(
        '还原配色',
        widget.saving || colors.isEmpty
            ? null
            : () => _save(theme.change(mode, <String, String>{})),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      for (final group in widget.page.groups.entries)
        if (group.value.first.id == 'accent')
          _colors(group.key, group.value)
        else
          Section(group.key, group.value.map(_row).toList()),
    ],
  );
}

class ColorModeControl extends StatelessWidget {
  const ColorModeControl({
    super.key,
    required this.mode,
    required this.onChanged,
  });
  final String mode;
  final ValueChanged<String>? onChanged;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Semantics(
      label: '颜色模式',
      child: Container(
        padding: const EdgeInsets.all(3),
        decoration: BoxDecoration(
          color: t.l1,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: t.border),
        ),
        child: LayoutBuilder(
          builder: (context, b) {
            final full = b.maxWidth < 380;
            Widget option(String id, String label) => RwAction(
              selected: id == mode,
              ripple: false,
              background: id == mode ? t.active : Colors.transparent,
              onPressed: onChanged == null
                  ? null
                  : () {
                      if (id != mode) onChanged!(id);
                    },
              child: Container(
                padding: EdgeInsets.symmetric(
                  horizontal: full ? 3 : 10,
                  vertical: 5,
                ),
                constraints: BoxConstraints(minHeight: full ? 35 : 32),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    if (b.maxWidth > 215) ...[
                      Icon(switch (id) {
                        'system' => LucideIcons.monitor,
                        'light' => LucideIcons.sun,
                        _ => LucideIcons.moon,
                      }, size: 15),
                      const SizedBox(width: 6),
                    ],
                    Flexible(
                      child: Text(
                        label,
                        style: TextStyle(
                          fontSize: t.uiSize - 1,
                          fontWeight: id == mode
                              ? FontWeight.w500
                              : FontWeight.w400,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            );
            return Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (final e in colorModes.entries)
                  if (full)
                    Expanded(
                      flex: e.key == 'system' ? 4 : 3,
                      child: option(e.key, e.value),
                    )
                  else
                    option(e.key, e.value),
              ],
            );
          },
        ),
      ),
    );
  }
}

class _ThemeText extends StatefulWidget {
  const _ThemeText({this.value});
  final String? value;
  @override
  State<_ThemeText> createState() => _ThemeTextState();
}

class _ThemeTextState extends State<_ThemeText> {
  final input = TextEditingController();
  @override
  void dispose() {
    input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Detail(
          widget.value == null
              ? '粘贴从 Rovewire 导出的主题 JSON。'
              : '复制下方 JSON，保存为 Rovewire-theme.json。',
        ),
        const SizedBox(height: 10),
        Container(
          decoration: BoxDecoration(
            color: t.l1,
            borderRadius: BorderRadius.circular(8),
          ),
          padding: const EdgeInsets.all(8),
          child: widget.value == null
              ? RwScrollArea(
                  builder: (wheel) => TextField(
                    scrollController: wheel,
                    autofillHints: null,
                    controller: input,
                    maxLines: 6,
                    autofocus: true,
                    style: settingsText(context),
                    decoration: const InputDecoration.collapsed(
                      hintText: '主题 JSON',
                    ),
                  ),
                )
              : SelectableText(
                  widget.value!,
                  style: TextStyle(fontFamily: t.mono, fontSize: t.uiSize - 1),
                  maxLines: 10,
                ),
        ),
        const SizedBox(height: 12),
        Wrap(
          spacing: 8,
          alignment: WrapAlignment.end,
          children: [
            QuietButton(
              widget.value == null ? '取消' : '关闭',
              () => Navigator.pop(context),
            ),
            if (widget.value == null)
              RwButton(
                label: '导入',
                primary: true,
                onPressed: () => Navigator.pop(context, input.text),
              ),
          ],
        ),
      ],
    );
  }
}

String _hex(Color color) =>
    '#${color.toARGB32().toRadixString(16).substring(2)}';
Color _parse(String value) =>
    Color(0xff000000 | int.parse(value.substring(1), radix: 16));

class _ColorField extends StatefulWidget {
  const _ColorField({
    super.key,
    required this.label,
    required this.value,
    required this.enabled,
    required this.onEdit,
    required this.onChanged,
  });
  final String label, value;
  final bool enabled;
  final VoidCallback onEdit;
  final Future<bool> Function(String) onChanged;
  @override
  State<_ColorField> createState() => _ColorFieldState();
}

class _ColorFieldState extends State<_ColorField> {
  late final _input = TextEditingController(text: widget.value);
  late final _focus = FocusNode()..addListener(_blur);
  final _prompt = SettingsPrompt();
  bool _saving = false;
  void _blur() {
    if (!_focus.hasFocus) _commit();
  }

  @override
  void didUpdateWidget(_ColorField old) {
    super.didUpdateWidget(old);
    if (widget.value != old.value && !_focus.hasFocus)
      _input.text = widget.value;
  }

  @override
  void dispose() {
    _prompt.dismiss();
    _focus.removeListener(_blur);
    _focus.dispose();
    _input.dispose();
    super.dispose();
  }

  Future<void> _commit() async {
    if (_saving || !_input.value.composing.isCollapsed) return;
    var next = _input.text.trim().toLowerCase();
    if (!next.startsWith('#')) next = '#$next';
    if (!validColor(next) || next == widget.value || !widget.enabled) {
      _input.text = widget.value;
      return;
    }
    _saving = true;
    final saved = await widget.onChanged(next);
    if (mounted) _input.text = saved ? next : widget.value;
    _saving = false;
  }

  Future<void> _pick() async {
    final next = await _prompt.show<String>(
      context,
      '选择${widget.label}',
      (_) => _PaletteEditor(_parse(widget.value)),
    );
    if (mounted && next != null && next != widget.value && widget.enabled)
      await widget.onChanged(next);
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final phone = MediaQuery.sizeOf(context).width < 560;
    final size = phone ? math.max(16.0, t.captionSize) : t.captionSize;
    return Container(
      width: 48 + size * 4.75,
      padding: const EdgeInsets.symmetric(horizontal: 5),
      decoration: BoxDecoration(
        color: t.l1,
        border: Border.all(color: t.border),
        borderRadius: BorderRadius.circular(22),
      ),
      child: Row(
        children: [
          Semantics(
            label: '选择${widget.label}',
            child: RwAction(
              radius: 14,
              onPressed: widget.enabled ? _pick : null,
              child: Container(
                width: 18,
                height: 18,
                margin: const EdgeInsets.all(4),
                decoration: BoxDecoration(
                  color: _parse(widget.value),
                  shape: BoxShape.circle,
                  border: Border.all(color: t.border2),
                ),
              ),
            ),
          ),
          Expanded(
            child: Focus(
              canRequestFocus: false,
              onKeyEvent: (_, e) {
                if (e is KeyDownEvent &&
                    e.logicalKey == LogicalKeyboardKey.escape &&
                    _input.value.composing.isCollapsed &&
                    _input.text != widget.value) {
                  _input.text = widget.value;
                  return KeyEventResult.handled;
                }
                return KeyEventResult.ignored;
              },
              child: Semantics(
                label: '${widget.label}色值',
                child: RwScrollArea(
                  builder: (wheel) => TextField(
                    scrollController: wheel,
                    autofillHints: null,
                    controller: _input,
                    focusNode: _focus,
                    autocorrect: false,
                    enableSuggestions: false,
                    onSubmitted: (_) => _commit(),
                    onChanged: (_) => widget.onEdit(),
                    cursorColor: t.accentBright,
                    style: TextStyle(
                      fontFamily: t.mono,
                      fontSize: size,
                      height: 1.5,
                      color: t.text,
                    ),
                    decoration: const InputDecoration(
                      isDense: true,
                      border: InputBorder.none,
                      contentPadding: EdgeInsets.symmetric(vertical: 6),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _PaletteEditor extends StatefulWidget {
  const _PaletteEditor(this.initial);
  final Color initial;
  @override
  State<_PaletteEditor> createState() => _PaletteEditorState();
}

class _PaletteEditorState extends State<_PaletteEditor> {
  late Color color = widget.initial;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          height: 54,
          decoration: BoxDecoration(
            color: color,
            borderRadius: BorderRadius.circular(10),
          ),
        ),
        const SizedBox(height: 8),
        Text(_hex(color), style: TextStyle(fontFamily: t.mono)),
        for (final (i, value) in [color.r, color.g, color.b].indexed)
          Row(
            children: [
              Text(['红', '绿', '蓝'][i]),
              Expanded(
                child: SliderTheme(
                  data: SliderTheme.of(context).copyWith(
                    activeTrackColor: t.accent,
                    inactiveTrackColor: t.border2,
                    trackHeight: 4,
                    thumbColor: t.accentBright,
                    overlayColor: t.accentSoft,
                    thumbShape: const RoundSliderThumbShape(
                      enabledThumbRadius: 7,
                    ),
                    trackShape: const RoundedRectSliderTrackShape(),
                    showValueIndicator: ShowValueIndicator.never,
                  ),
                  child: Slider(
                    value: value,
                    semanticFormatterCallback: (v) => '${(v * 255).round()}',
                    onChanged: (v) => setState(
                      () => color = color.withValues(
                        red: i == 0 ? v : null,
                        green: i == 1 ? v : null,
                        blue: i == 2 ? v : null,
                      ),
                    ),
                  ),
                ),
              ),
              SizedBox(width: 34, child: Text('${(value * 255).round()}')),
            ],
          ),
        Wrap(
          spacing: 8,
          children: [
            QuietButton('取消', () => Navigator.pop(context)),
            RwButton(
              label: '应用',
              primary: true,
              onPressed: () => Navigator.pop(context, _hex(color)),
            ),
          ],
        ),
      ],
    );
  }
}
