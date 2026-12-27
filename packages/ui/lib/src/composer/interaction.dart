import 'dart:convert';

import '../core/json.dart';

const _titles = {
  'command_approval': '运行命令',
  'file_approval': '修改文件',
  'permissions': '请求权限',
  'approval': '请求确认',
  'confirm': '确认操作',
  'select': '选择一项',
  'editor': '编辑内容',
  'input': '填写内容',
  'elicitation': '提供信息',
  'question': '请回答',
  'request_user_input': '请回答',
};

void _require(bool valid) {
  if (!valid) throw const FormatException();
}

String _required(Object? value) {
  final text = string(value);
  _require(text.trim().isNotEmpty);
  return text;
}

/// An incomplete list of grants or options must never become a narrower-looking
/// representation of an action which actually has wider effects.
List<T> _rows<T>(
  Object? raw,
  T Function(Json) decode, {
  bool optional = false,
}) {
  if (raw == null && optional) return [];
  final rows = objects(raw);
  final ids = <String>{};
  _require(
    raw is List && rows.length == raw.length && (optional || rows.isNotEmpty),
  );
  return [
    for (final row in rows)
      if (ids.add(_required(row['id'])))
        decode(row)
      else
        throw const FormatException(),
  ];
}

class AnswerOption {
  const AnswerOption(this.id, this.label, [this.detail = '']);
  final String id, label, detail;

  factory AnswerOption.fromJson(Json item) => AnswerOption(
    _required(item['id']),
    _required(item['label']),
    string(item['description']),
  );

  factory AnswerOption.permission(Json item, {bool rule = false}) {
    final id = _required(item['id']);
    final display = _required(item['display']);
    final kind = item['kind'];
    final action = item['action'];
    _require(
      rule
          ? (kind == 'network' || kind == 'exec') &&
                (action == 'allow' || action == 'deny')
          : kind == 'network' || kind == 'filesystem',
    );
    final prefix = action == 'deny' ? '添加阻止规则' : '添加允许规则';
    if (!RegExp(r'^\s*[\[{]').hasMatch(display)) {
      return rule
          ? AnswerOption(id, prefix, display)
          : AnswerOption(id, display);
    }
    final value = object(jsonDecode(display));
    if (!rule &&
        kind == 'network' &&
        value.length == 1 &&
        value['enabled'] == true) {
      return AnswerOption(id, '访问网络');
    }
    if (!rule && kind == 'filesystem') {
      _require(value.keys.every((key) => key == 'read' || key == 'write'));
      final paths = <String>[];
      for (final key in ['read', 'write']) {
        if (!value.containsKey(key)) continue;
        final list = value[key];
        if (list is! List) throw const FormatException();
        for (final path in list) {
          paths.add((key == 'read' ? '读取 ' : '写入 ') + _required(path));
        }
      }
      _require(paths.isNotEmpty);
      return AnswerOption(id, '访问文件', paths.join('\n'));
    }
    _require(rule && value.length == 1);
    if (kind == 'exec' && action == 'allow') {
      final policy = object(value['acceptWithExecpolicyAmendment']);
      final args = policy['execpolicy_amendment'];
      if (policy.length != 1 || args is! List || args.isEmpty)
        throw const FormatException();
      final command = args
          .map(_required)
          .map(
            (arg) =>
                RegExp(r'''[\s"']''').hasMatch(arg) ? jsonEncode(arg) : arg,
          )
          .join(' ');
      return AnswerOption(id, '添加命令允许规则', command);
    }
    final network = object(value['applyNetworkPolicyAmendment']);
    final change = object(network['network_policy_amendment']);
    _require(
      kind == 'network' &&
          network.length == 1 &&
          change.length == 2 &&
          change['action'] == action,
    );
    return AnswerOption(id, prefix, _required(change['host']));
  }
}

class Question {
  Question.fromJson(Json row)
    : id = _required(row['id']),
      text = _required(row['text']),
      header = string(row['header']),
      detail = string(row['detail']),
      multiple = row['multiple'] == true,
      custom = row['allow_custom'] == true,
      options = _rows(
        row['options'],
        AnswerOption.fromJson,
        optional: row['allow_custom'] == true,
      ) {
    _require(row['is_secret'] != true);
  }
  final String id, text, header, detail;
  final List<AnswerOption> options;
  final bool multiple, custom;
  String get prompt => options.isEmpty
      ? '输入回答'
      : multiple
      ? '补充说明'
      : '输入其他答案';
}

class AnswerField {
  AnswerField.fromJson(Json row)
    : id = _required(row['id']),
      label = _required(row['label']),
      type = _required(row['type']),
      required = row['required'] == true {
    _require(row['is_secret'] != true && row['required'] is bool);
    _require(
      const {
        'boolean',
        'enum',
        'multi_enum',
        'string',
        'integer',
        'number',
      }.contains(type),
    );
    if (type == 'enum' || type == 'multi_enum') {
      options = _rows(row['choices'], AnswerOption.fromJson);
    } else {
      _require(row['choices'] == null);
      options = type == 'boolean'
          ? const [AnswerOption('true', '是'), AnswerOption('false', '否')]
          : [];
    }
    min = _bound(row['min']);
    max = _bound(row['max']);
    _require(min == null || max == null || min! <= max!);
  }
  static num? _bound(Object? value) {
    if (value == null) return null;
    if (value is num && value.isFinite) return value;
    throw const FormatException();
  }

  final String id, label, type;
  final bool required;
  late final List<AnswerOption> options;
  late final num? min, max;
  bool get multiple => type == 'multi_enum';
  String get hint => min != null || max != null
      ? [if (min != null) '最小 $min', if (max != null) '最大 $max'].join('，')
      : type == 'integer'
      ? '输入整数'
      : type == 'number'
      ? '输入数字'
      : '输入内容';

  Object? read(AnswerValue value) {
    if (options.isNotEmpty) {
      final ids = value.selected(options);
      if (ids.isEmpty) return null;
      if (type == 'boolean') return ids.first == 'true';
      return multiple ? ids : ids.first;
    }
    if (value.text.trim().isEmpty) return null;
    if (type == 'string') return value.text;
    if (!RegExp(
      r'^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$',
    ).hasMatch(value.text))
      return null;
    final number = num.tryParse(value.text);
    if (number == null ||
        !number.isFinite ||
        (min != null && number < min!) ||
        (max != null && number > max!))
      return null;
    if (type == 'integer') {
      if (number.abs() > 9007199254740991 || number != number.truncate())
        return null;
      return number.toInt();
    }
    return number;
  }
}

class InteractionRequest {
  InteractionRequest.fromJson(
    Json item, {
    required bool canRespond,
    required String turn,
    required String attempt,
    required String permission,
  }) : id = string(item['interaction_id']),
       revision = string(item['revision']),
       kind = string(item['kind']) {
    final originalTurn = string(item['turn_id'], turn);
    final originalAttempt = string(item['attempt_id'], attempt);
    final background = question && item['is_blocking'] == false;
    final sameTurn =
        (turn.isEmpty || turn == originalTurn) &&
        (attempt.isEmpty || attempt == originalAttempt);
    identity = jsonEncode([
      permission,
      originalTurn,
      originalAttempt,
      id,
      revision,
      kind,
    ]);
    if (!canRespond ||
        (!background && !sameTurn) ||
        !_titles.containsKey(kind) ||
        id.trim().isEmpty ||
        revision.trim().isEmpty ||
        item['is_secret'] == true)
      return;
    try {
      _decode(item);
      answerable = true;
      version = jsonEncode(item);
    } on FormatException {
      // Never render a truncated permission, secret input or unrecognised rule.
    }
  }
  final String id, revision, kind;
  late final String identity;
  String version = '';
  bool answerable = false;
  bool get question => kind == 'question' || kind == 'request_user_input';
  bool get approval => const {
    'approval',
    'command_approval',
    'file_approval',
    'permissions',
    'elicitation',
  }.contains(kind);
  String get title => answerable ? _titles[kind]! : '待处理请求';
  String get preview => !answerable
      ? '请在原应用中处理此请求。'
      : question
      ? questions.first.text
      : instructions.firstOrNull ?? '';
  String scopeLabel = '', placeholder = '', prefill = '';
  bool decline = false, cancel = false;
  List<String> instructions = const [];
  List<Question> questions = const [];
  List<AnswerField> fields = const [];
  List<AnswerOption> options = const [], grants = const [], ranges = const [];

  void _decode(Json item) {
    final offered = strings(item['available_decisions']);
    decline = offered.contains('decline');
    cancel = offered.contains('cancel');
    final prompt = string(item['prompt']);
    final form = object(item['form']);
    if (item['form'] != null) {
      _require(approval && const {'url', 'form'}.contains(form['mode']));
      if (form['mode'] == 'url') _required(form['url']);
    }
    instructions = {
      string(form['message']),
      string(item['title']),
      prompt,
      string(item['reason']),
      string(form['url']),
    }.where((text) => text.trim().isNotEmpty).toList();
    if (question) {
      questions = _rows(item['questions'], Question.fromJson);
      instructions.removeWhere(
        (line) =>
            questions.any((q) => [q.text, q.detail, q.header].contains(line)),
      );
    } else if (!approval) {
      if (kind == 'confirm') _require(instructions.isNotEmpty);
      if (kind == 'select')
        options = _rows(item['choices'], AnswerOption.fromJson);
      placeholder = string(item['placeholder'], '输入内容');
      prefill = string(item['prefill']);
    } else {
      fields = _rows(form['fields'], AnswerField.fromJson, optional: true);
      if (kind == 'permissions') {
        grants = _rows(item['permissions'], AnswerOption.permission);
      } else {
        _require(
          item['permissions'] == null ||
              item['permissions'] is List &&
                  (item['permissions'] as List).isEmpty,
        );
      }
      _require(instructions.isNotEmpty || grants.isNotEmpty);
      final rules = offered.contains('allow_rule')
          ? _rows(
              item['rules'],
              (entry) => AnswerOption.permission(entry, rule: true),
            )
          : <AnswerOption>[];
      ranges = [
        if (offered.contains('allow_once'))
          AnswerOption(
            'allow_once',
            form.isNotEmpty
                ? '提交'
                : item['scope'] == 'turn'
                ? '本轮允许'
                : '允许一次',
          ),
        if (offered.contains('allow_session'))
          const AnswerOption('allow_session', '本会话允许'),
        for (final rule in rules)
          AnswerOption('rule/${rule.id}', rule.label, rule.detail),
      ];
      _require(ranges.isNotEmpty || decline || cancel);
      if (form.isEmpty && !chooseRange) {
        scopeLabel =
            const {
              'once': '仅本次',
              'turn': '当前回合',
              'session': '当前会话',
              'request': '当前请求',
            }[item['scope']] ??
            '';
      }
    }
  }

  bool get chooseRange =>
      ranges.length > 1 ||
      (ranges.firstOrNull?.id.startsWith('rule/') ?? false);
  Json response(Json answer) => {
    'interactionId': id,
    'revision': revision,
    ...answer,
  };
}

class AnswerValue {
  final ids = <String>{};
  String text = '';
  bool custom = false;
  List<String> selected(List<AnswerOption> options) => [
    for (final option in options)
      if (ids.contains(option.id)) option.id,
  ];

  void select(String id, bool multiple) {
    if (multiple && ids.remove(id)) return;
    if (!multiple) {
      ids.clear();
      custom = false;
    }
    ids.add(id);
  }

  void useCustom(bool checked, bool multiple) {
    custom = checked;
    if (checked && !multiple) ids.clear();
  }
}

class InteractionDraft {
  InteractionDraft(InteractionRequest request) {
    value.text = request.prefill;
    if (request.ranges.isNotEmpty &&
        (!request.chooseRange || request.ranges.first.id == 'allow_once')) {
      range.ids.add(request.ranges.first.id);
    }
  }
  int page = 0;
  final value = AnswerValue(), grants = AnswerValue(), range = AnswerValue();
  final _values = <String, AnswerValue>{};
  AnswerValue field(String id) => _values.putIfAbsent(id, AnswerValue.new);

  Json? answer(Question question) {
    final entry = field(question.id);
    final ids = entry.selected(question.options);
    final text = entry.custom ? entry.text : '';
    if (ids.isEmpty && text.trim().isEmpty) return null;
    return {
      'id': question.id,
      'selected_ids': ids,
      if (text.trim().isNotEmpty) 'custom': text,
    };
  }

  Json? primary(InteractionRequest request) {
    if (!request.answerable) return null;
    if (request.question) {
      final answers = request.questions.map(answer).toList();
      return answers.contains(null) ? null : {'answers': answers};
    }
    if (request.kind == 'confirm') return {'value': true};
    if (request.kind == 'select') {
      final selected = value.selected(request.options);
      return selected.isEmpty ? null : {'value': selected.single};
    }
    if (!request.approval)
      return value.text.trim().isEmpty ? null : {'value': value.text};
    final choice = range.selected(request.ranges).firstOrNull;
    if (choice == null) return null;
    final rule = choice.startsWith('rule/');
    final selected = grants.selected(request.grants);
    if (request.kind == 'permissions' && selected.isEmpty) return null;
    final fields = <String, dynamic>{};
    for (final spec in request.fields) {
      final entry = field(spec.id);
      final result = spec.read(entry);
      if (result == null && (spec.required || entry.text.isNotEmpty))
        return null;
      if (result != null) fields[spec.id] = result;
    }
    return {
      'decision': rule ? 'allow_rule' : choice,
      if (rule) 'rule_id': choice.substring(5),
      if (selected.isNotEmpty) 'grant_ids': selected,
      if (request.fields.isNotEmpty) 'fields': fields,
    };
  }
}
