import 'dart:convert';

import '../core/json.dart';

enum Directory { models, permissions, modes, reasoning }

String effortLabel(String value) =>
    const {
      'minimal': '最低',
      'low': '低',
      'medium': '中',
      'high': '高',
      'xhigh': '超高',
      'max': '最高',
      'off': '关闭',
      'none': '关闭',
      'default': '默认',
      'auto': '自动',
    }[value] ??
    value;

typedef ModelRef = ({String provider, String id});

ModelRef _model(Json item) => (
  provider: string(item['provider_id'], string(item['provider'])),
  id: string(item['model_id']),
);

String _label(Json item, String fallback) {
  final label = string(item['label'], string(item['name']));
  return label.trim().isEmpty ? fallback : label;
}

class SessionSettings {
  SessionSettings(
    Json session,
    bool Function(String) enabled, {
    required this.editable,
  }) {
    final ops = object(object(session['capabilities'])['operations']);
    List<String> scopes(String name) =>
        enabled(name) ? strings(object(ops[name])['scopes']) : [];
    String selectionScope(String name) {
      final values = scopes(name);
      final scope = name == 'model.select'
          ? string(session['scopeEffect'], values.firstOrNull ?? '')
          : values.firstOrNull;
      return values.contains(scope) &&
              const {
                'session',
                'session_and_host_default',
                'next_turn',
                'current_turn',
              }.contains(scope)
          ? scope!
          : '';
    }

    final current = object(session['model']);
    final policy = object(session['permissions']);
    final execution = object(session['executionMode']);
    final next = session['mode'] == 'continue'
        ? object(session['pendingSettings'])
        : <String, dynamic>{};
    final target = _model(object(next['model']));
    model = _model(current);
    pendingModel = target.id.isEmpty || target.provider.isEmpty ? null : target;
    modelName = _label(current, model.id.isEmpty ? '选择模型' : model.id);
    effort = string(
      session['thinkingLevel'],
      string(current['thinking_level'], string(current['reasoning_effort'])),
    );
    // Keep declared defaults separate from observations used to confirm writes.
    final currentOption = SettingOption.fromModel(current);
    shownEffort = effort.isNotEmpty ? effort : currentOption.defaultLabel;
    effortLookup =
        effort.isEmpty &&
        !current.containsKey('efforts') &&
        model.id.isNotEmpty &&
        model.provider.isNotEmpty &&
        pendingModel == null &&
        enabled('model.list') &&
        enabled('reasoning.select');
    modelRevision = string(current['revision']);
    pendingEffort = pendingModel == null ? '' : string(next['effort']);
    preset = string(policy['current']);
    pendingPreset = string(next['presetId']);
    mode = string(execution['mode_id']);
    modeRevision = string(execution['revision']);
    modeName =
        _label(execution, mode.isEmpty ? '执行模式' : mode) +
        (execution['source'] == 'cached' && mode.isNotEmpty ? '（上次记录）' : '');
    pendingMode = string(next['modeId']);
    String presetName(String id) {
      final item = objects(
        policy['items'],
      ).where((row) => row['id'] == id).firstOrNull;
      return _label(item ?? const {}, id.isEmpty ? '由 Agent 管理' : id);
    }

    permissionName = presetName(preset);
    hasPermissions = policy.isNotEmpty || enabled('permission.list');
    listPermissions = enabled('permission.list');
    listModels = enabled('model.list');
    modelScope = selectionScope('model.select');
    reasoningScope = selectionScope('reasoning.select');
    canSetPermission =
        editable &&
        listPermissions &&
        scopes('permission.select').contains('session') &&
        policy['live'] != false;
    canSetMode =
        editable &&
        modeRevision.isNotEmpty &&
        enabled('mode.list') &&
        scopes('mode.select').contains('session');
    final parts = [
      if (pendingModel != null) pendingModel!.id,
      if (pendingEffort.isNotEmpty) '思考 ${effortLabel(pendingEffort)}',
      if (pendingPreset.isNotEmpty) '权限 ${presetName(pendingPreset)}',
      if (pendingMode.isNotEmpty) '模式 $pendingMode',
    ];
    hasDeferred = parts.isNotEmpty;
    notice = hasDeferred
        ? '下次发送 · ${parts.join(' · ')}'
        : switch (session['notice']) {
            '待下次发送生效' => '设置将在下次发送时生效',
            '已交回，未生效设置已作废' => '已交回会话，下次发送的设置已取消',
            '会话已推进，待应用设置已结束，请核对实际设置' => '请核对当前会话设置。',
            _ => '',
          };
    revision = jsonEncode([
      editable,
      model.provider,
      model.id,
      current['revision'],
      effort,
      preset,
      policy['live'],
      modeRevision,
      mode,
      next,
      canSetMode,
      canSetPermission,
      listModels,
      listPermissions,
      modelScope,
      reasoningScope,
    ]);
  }

  final bool editable;
  late final String modelName,
      effort,
      mode,
      modeName,
      modeRevision,
      preset,
      permissionName,
      pendingEffort,
      pendingMode,
      pendingPreset,
      modelScope,
      reasoningScope,
      notice,
      revision;
  late final String shownEffort, modelRevision;
  late final bool effortLookup;
  late final ModelRef model;
  late final ModelRef? pendingModel;
  late final bool canSetPermission,
      canSetMode,
      listModels,
      hasPermissions,
      listPermissions,
      hasDeferred;

  bool get canSetModel => editable && listModels && modelScope.isNotEmpty;
  bool get canSetEffort => editable && listModels && reasoningScope.isNotEmpty;
  bool get showModel => listModels || model.id.isNotEmpty || effort.isNotEmpty;
  ModelRef get target => pendingModel ?? model;
  String get targetEffort => pendingEffort.isNotEmpty
      ? pendingEffort
      : target == model
      ? effort
      : '';
  String get targetPreset => pendingPreset.isNotEmpty ? pendingPreset : preset;
  String get targetMode => pendingMode.isNotEmpty ? pendingMode : mode;

  bool observes(SettingChange change) => switch (change.directory) {
    Directory.models => target == change.option.model,
    Directory.reasoning =>
      target == change.option.model && targetEffort == change.effort,
    Directory.permissions => targetPreset == change.option.id,
    Directory.modes => targetMode == change.option.id,
  };
}

class SettingOption {
  const SettingOption(
    this.id,
    this.name,
    this.selectable, {
    this.description = '',
    this.provider = '',
    this.efforts = const [],
    this.defaultEffort = '',
  });
  final String id, name, description, provider, defaultEffort;
  final bool selectable;
  final List<String> efforts;
  ModelRef get model => (provider: provider, id: id);

  String get defaultLabel => efforts.isEmpty
      ? ''
      : efforts.contains(defaultEffort)
      ? defaultEffort
      : 'default';

  factory SettingOption.fromModel(Json item) {
    final ref = _model(item);
    return SettingOption(
      ref.id,
      _label(item, ref.id),
      item['available'] == true && item['selectable'] != false,
      provider: ref.provider,
      efforts: strings(
        item['efforts'],
      ).where((e) => e.trim().isNotEmpty).toSet().toList(),
      defaultEffort: string(item['default_effort']),
    );
  }

  factory SettingOption.fromPreset(Json item) {
    final id = string(item['id']);
    return SettingOption(
      id,
      _label(item, id),
      item['selectable'] == true &&
          item['disabled'] != true &&
          item['available'] != false,
      description: string(item['description']),
    );
  }
}

class SettingChange {
  const SettingChange(
    this.directory,
    this.option,
    this.scope, {
    this.effort = '',
  });
  final Directory directory;
  final SettingOption option;
  final String scope, effort;

  bool get affectsDefault => scope == 'session_and_host_default';
  Json get payload => {
    'action': 'select',
    'scope': scope,
    'confirm': true,
    if (directory == Directory.models || directory == Directory.reasoning)
      'model': {'provider_id': option.provider, 'model_id': option.id}
    else
      'id': option.id,
    if (directory == Directory.reasoning) 'effort': effort,
  };
}

/// Catalog pages belong to their opening snapshot. A changed mode revision or
/// permission policy invalidates the whole page, including any selection.
class CatalogPage {
  CatalogPage.fromResponse(
    Directory directory,
    Json response,
    SessionSettings settings,
  ) {
    final result = object(response['result']);
    if (result.isEmpty) throw const FormatException();
    next = result['has_more'] == true ? string(result['next']) : '';
    partial = objects(result['failures']).isNotEmpty;
    switch (directory) {
      case Directory.permissions:
        final value = object(result['value']);
        changed =
            settings.preset.isNotEmpty && settings.preset != value['current'];
        live = value['live'] == true;
        items = objects(value['items']).map(SettingOption.fromPreset).toList();
      case Directory.modes:
        final current = object(result['current']);
        changed =
            settings.modeRevision != current['revision'] ||
            settings.mode != string(current['mode_id']);
        items = [
          for (final item in objects(result['items']))
            SettingOption(
              string(item['id']),
              _label(item, string(item['id'])),
              item['selectable'] == true,
              description: string(item['description']),
            ),
        ];
      case Directory.models:
        items = [
          for (final model in objects(
            result['models'],
          ).map(SettingOption.fromModel))
            if (model.provider.isNotEmpty &&
                (settings.canSetModel || model.model == settings.target))
              model,
        ];
      case Directory.reasoning:
        final model = SettingOption.fromModel({
          ...object(result['model']),
          'efforts': result['efforts'],
        });
        changed = model.model != settings.target;
        items = [model];
    }
  }
  late final List<SettingOption> items;
  late final String next;
  late final bool partial;
  bool changed = false, live = true;
}
