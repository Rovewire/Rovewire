import 'package:flutter/services.dart' show TextInputFormatter;
import '../design/components.dart';
import 'controls.dart';
import 'pairing_data.dart';

class _CodeFormatter extends TextInputFormatter {
  @override
  TextEditingValue formatEditUpdate(
    TextEditingValue oldValue,
    TextEditingValue newValue,
  ) {
    if (!newValue.composing.isCollapsed) return newValue;
    final raw = compactCode(newValue.text);
    if (raw.length > 16 || raw.contains(RegExp('[^a-zA-Z0-9]')))
      return newValue;
    final text = groupedCode(raw);
    int offset(int position) => groupedCode(
      compactCode(
        newValue.text.substring(0, position.clamp(0, newValue.text.length)),
      ),
    ).length;
    return TextEditingValue(
      text: text,
      selection: TextSelection(
        baseOffset: offset(newValue.selection.baseOffset),
        extentOffset: offset(newValue.selection.extentOffset),
      ),
    );
  }
}

class CodePrompt extends StatefulWidget {
  const CodePrompt(this.device, {super.key});
  final Device device;
  @override
  State<CodePrompt> createState() => _CodePromptState();
}

class _CodePromptState extends State<CodePrompt> {
  final _input = TextEditingController();
  void _submit() {
    final code = compactCode(_input.text);
    if (!validCode(code) || !_input.value.composing.isCollapsed) return;
    _input.clear();
    Navigator.pop(context, code);
  }

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final code = compactCode(_input.text);
    final invalid = code.length > 16 || code.contains(RegExp('[^a-zA-Z0-9]'));
    final border = OutlineInputBorder(
      borderRadius: BorderRadius.circular(8),
      borderSide: BorderSide(color: invalid ? t.danger : t.border2),
    );
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(widget.device.name),
        Detail(widget.device.detail),
        const SizedBox(height: 8),
        const Text('输入对方电脑上显示的 16 位配对码，字母区分大小写。'),
        const SizedBox(height: 12),
        Semantics(
          label: '配对码',
          child: RwScrollArea(
            builder: (wheel) => TextField(
              scrollController: wheel,
              controller: _input,
              autofocus: true,
              autocorrect: false,
              enableSuggestions: false,
              enableIMEPersonalizedLearning: false,
              autofillHints: null,
              textAlign: TextAlign.center,
              textDirection: TextDirection.ltr,
              inputFormatters: [_CodeFormatter()],
              onSubmitted: (_) => _submit(),
              onChanged: (_) => setState(() {}),
              cursorColor: t.accentBright,
              style: TextStyle(fontFamily: t.mono, fontSize: 16, color: t.text),
              decoration: InputDecoration(
                filled: true,
                fillColor: t.l1,
                hintText: '••••-••••-••••-••••',
                hintStyle: TextStyle(color: t.muted),
                isDense: true,
                enabledBorder: border,
                focusedBorder: border.copyWith(
                  borderSide: BorderSide(
                    color: invalid ? t.danger : t.accentBright,
                  ),
                ),
              ),
            ),
          ),
        ),
        if (invalid) const Detail('请输入 16 位英文字母或数字。', error: true, live: true),
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          alignment: WrapAlignment.end,
          children: [
            QuietButton('取消', () {
              _input.clear();
              Navigator.pop(context);
            }),
            RwButton(
              label: '发送配对请求',
              primary: true,
              onPressed: validCode(code) ? _submit : null,
            ),
          ],
        ),
      ],
    );
  }
}

class PairingMatrix extends CustomPainter {
  const PairingMatrix(this.rows);
  final List<String> rows;
  @override
  void paint(Canvas canvas, Size size) {
    final n = rows.length;
    final unit = size.shortestSide / (n + 8);
    final ink = Paint()..isAntiAlias = false;
    canvas.drawRect(Offset.zero & size, ink..color = Colors.white);
    ink.color = Colors.black;
    final dark = RegExp('1+');
    for (var y = 0; y < n; y++) {
      for (final run in dark.allMatches(rows[y])) {
        canvas.drawRect(
          Rect.fromLTRB(
            (4 + run.start) * unit,
            (4 + y) * unit,
            (4 + run.end) * unit,
            (5 + y) * unit,
          ),
          ink,
        );
      }
    }
  }

  @override
  bool shouldRepaint(PairingMatrix old) => old.rows != rows;
}

class GrantPicker extends StatelessWidget {
  const GrantPicker(this.options, this.selected, this.onToggle, {super.key});
  final List<Share> options;
  final Set<String> selected;
  final ValueChanged<String> onToggle;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SizedBox(height: 12),
        const Text('允许访问的工作区', style: TextStyle(fontWeight: FontWeight.w500)),
        for (final share in options)
          Container(
            decoration: BoxDecoration(
              border: Border(top: BorderSide(color: t.border)),
            ),
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Row(
              children: [
                Tick(
                  selected: selected.contains(share.id),
                  label: share.name,
                  onTap: () => onToggle(share.id),
                ),
                Expanded(
                  child: RwAction(
                    onPressed: () => onToggle(share.id),
                    ripple: false,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Row(
                        children: [
                          Icon(
                            LucideIcons.folder,
                            size: 16,
                            color: t.secondary,
                          ),
                          const SizedBox(width: 8),
                          Expanded(child: Text(share.name)),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        Detail(
          selected.isNotEmpty
              ? '对方可查看所选工作区的文件和会话，使用本机 Agent 发送消息和确认操作。请只授权信任的电脑。'
              : options.isEmpty
              ? '暂无可用工作区。对方无法访问任何目录。'
              : '未选择工作区。对方无法访问任何目录。',
          live: true,
        ),
        const SizedBox(height: 12),
      ],
    );
  }
}
