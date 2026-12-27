import 'dart:convert';

import '../core/json.dart';

const colorModes = {'system': '跟随系统', 'light': '浅色', 'dark': '深色'};
const themePresets = {
  'glacier': 'Rovewire',
  'neutral': '中性灰',
  'tide': '青碧',
  'paper': '暖灰',
  'mist': '冷灰',
  'alloy': '钛灰与黄',
};
const colorLabels = {'accent': '强调色', 'background': '背景', 'foreground': '前景'};
const themeChoices = <String, Map<Object, String>>{
  'preset': themePresets,
  'contrast': {'system': '跟随系统', 'more': '开启', 'normal': '关闭'},
  'font': {'system': '系统默认', 'sans': '无衬线', 'serif': '衬线'},
  'monoFont': {
    'system': '系统默认',
    'jetbrains': 'JetBrains Mono',
    'cascadia': 'Cascadia Code',
  },
  'size': {
    13: '13 px',
    14: '14 px',
    15: '15 px',
    16: '16 px',
    17: '17 px',
    18: '18 px',
    20: '20 px',
  },
  'density': {'compact': '紧凑', 'normal': '标准', 'relaxed': '宽松'},
  'width': {640: '紧凑', 768: '标准', 920: '宽', 1080: '超宽'},
  'motion': {'subtle': '轻柔', 'normal': '标准', 'full': '舒展'},
};
const _defaults = <String, Object>{
  'preset': 'glacier',
  'contrast': 'system',
  'font': 'system',
  'monoFont': 'system',
  'size': 15,
  'density': 'normal',
  'width': 768,
  'motion': 'normal',
  'reduced': false,
  'light': <String, String>{},
  'dark': <String, String>{},
};

bool validColor(Object? value) =>
    value is String && RegExp(r'^#[0-9a-fA-F]{6}$').hasMatch(value);

/// Only allowlisted view options can cross a theme file boundary.
class ThemeProfile {
  const ThemeProfile.defaults() : mode = 'system', appearance = _defaults;
  const ThemeProfile._(this.mode, this.appearance);
  final String mode;
  final Json appearance;
  static const maxBytes = 16 * 1024;

  factory ThemeProfile.preferences(Json prefs) {
    final a = object(prefs['appearance']);
    return ThemeProfile._(
      colorModes.containsKey(prefs['mode']) ? string(prefs['mode']) : 'system',
      Map.unmodifiable({
        for (final entry in themeChoices.entries)
          entry.key:
              entry.value.keys.where((id) => id == a[entry.key]).firstOrNull ??
              _defaults[entry.key]!,
        'reduced': a['reduced'] == true,
        for (final key in ['dark', 'light'])
          key: Map<String, String>.unmodifiable({
            for (final color in object(a[key]).entries)
              if (colorLabels.containsKey(color.key) && validColor(color.value))
                color.key: color.value as String,
          }),
      }),
    );
  }

  static ThemeProfile? parse(Json data) {
    final a = object(data['appearance']);
    if (data.length != 3 ||
        data['version'] != 1 ||
        !colorModes.containsKey(data['mode']) ||
        a.length != _defaults.length ||
        a['reduced'] is! bool ||
        !themeChoices.entries.every((e) => e.value.containsKey(a[e.key])))
      return null;
    for (final key in ['light', 'dark']) {
      if (a[key] is! Json ||
          !object(a[key]).entries.every(
            (e) => colorLabels.containsKey(e.key) && validColor(e.value),
          ))
        return null;
    }
    return ThemeProfile.preferences(data);
  }

  static ThemeProfile? decode(String source) {
    if (source.length > maxBytes || utf8.encode(source).length > maxBytes)
      return null;
    try {
      return parse(object(jsonDecode(source)));
    } on FormatException {
      return null;
    }
  }

  String get preset => appearance['preset'] as String;
  bool get reduced => appearance['reduced'] == true;
  Json colors(String scheme) => object(appearance[scheme]);
  Json change(String key, Object value) => {
    'appearance': {
      ...appearance,
      key: value,
      if (key == 'preset') ...{
        'light': <String, String>{},
        'dark': <String, String>{},
      },
    },
  };
  Json get patch => {'mode': mode, 'appearance': appearance};
  Json get snapshot => {'version': 1, ...patch};
  String encode() => const JsonEncoder.withIndent('  ').convert(snapshot);
}
