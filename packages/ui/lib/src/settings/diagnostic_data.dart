import '../composer/attachments.dart' show ComposerAttachment, AttachmentPolicy;
import '../core/json.dart';

String environmentLabel(String value) {
  const labels = {
    'linux': 'Linux',
    'win32': 'Windows',
    'darwin': 'macOS',
    'android': 'Android',
    'freebsd': 'FreeBSD',
    'openbsd': 'OpenBSD',
    'netbsd': 'NetBSD',
    'aix': 'AIX',
    'sunos': 'SunOS',
  };
  final prefix = value.startsWith('本机 · ') ? '本机 · ' : '';
  final key = value.substring(prefix.length);
  return prefix + (labels[key] ?? key);
}

String _value(Object? value) => value is num
    ? '$value'
    : string(value).isEmpty
    ? '—'
    : string(value);

class DiagnosticHost {
  DiagnosticHost._(
    this.id,
    this.name,
    this.version,
    this.connected,
    this.status,
    this.fields,
    this.url,
    this.localCredentials,
  );
  final String id, name, version, status;
  final bool connected, localCredentials;
  final Map<String, String> fields;
  final Uri? url;
  static List<DiagnosticHost> project(Json status, Json catalog) {
    final managed = objects(object(status['connections'])['installations'])
        .where((d) => d['selected'] == true || d['connected'] == true)
        .map((d) => string(d['agent']))
        .toSet();
    final sources = object(status['agents'] ?? status['hosts']);
    final lan = object(status['lan']), peer = object(lan['peer']);
    final hosts = <DiagnosticHost>[];
    void add(String key, Json d, bool fromCatalog) {
      if (key.isEmpty) return;
      final remoteId = RegExp(r'^lan-[\w-]{16}-(.+)$').firstMatch(key);
      final id = remoteId == null ? string(d['host'], key) : key;
      final device = string(d['deviceId']);
      final remote =
          remoteId != null ||
          (device.isNotEmpty && device != object(lan['local'])['id']);
      final offline =
          d['offline'] == true ||
          remote &&
              (device.isEmpty ||
                  peer['id'] != device ||
                  peer['role'] != 'controller' ||
                  peer['state'] != 'connected');
      final connected =
          !offline &&
          (fromCatalog ? d['state'] == 'ready' : d['connected'] == true);
      final credentials = d['credentials'];
      final delegated =
          credentials == null &&
          (d.containsKey('credentials') || managed.contains(id));
      final proof = fromCatalog ? <String, dynamic>{} : object(d['proof']);
      final credentialsLabel = delegated
          ? '由宿主管理'
          : credentials == true
          ? '已就绪'
          : credentials == false
          ? '缺失'
          : '未报告';
      final verification = delegated
          ? '在会话中验证'
          : proof['verified'] == true
          ? '已验证'
          : credentials == false
          ? '缺少本机凭据'
          : proof['error'] != null
          ? '未通过'
          : credentials == true
          ? '尚未验证'
          : '未报告';
      final model = fromCatalog
          ? ''
          : string(
              d['catalogModel'],
              credentials is bool ? string(status['model']) : '',
            );
      final name = string(d['label']).trim();
      final url = Uri.tryParse(string(d['nativeUrl']));
      hosts.add(
        DiagnosticHost._(
          id,
          name.isEmpty ? (remoteId?.group(1) ?? id).toUpperCase() : name,
          fromCatalog ? '' : string(d['version']),
          connected,
          offline
              ? 'offline'
              : string(d[fromCatalog ? 'state' : 'status'], '离线'),
          {
            '宿主标识': _value(d['hostRef']),
            '目录模型': model.isEmpty
                ? delegated
                      ? '由宿主管理'
                      : '未报告'
                : model,
            '凭据状态': credentialsLabel,
            if (string(proof['providerModel']).isNotEmpty)
              '实测模型': string(proof['providerModel']),
            '标记验证': verification,
          },
          !fromCatalog &&
                  !remote &&
                  url != null &&
                  const {'http', 'https'}.contains(url.scheme) &&
                  url.host.isNotEmpty &&
                  url.userInfo.isEmpty &&
                  !url.hasQuery &&
                  !url.hasFragment
              ? url
              : null,
          credentials is bool,
        ),
      );
    }

    for (final e in sources.entries) {
      if (e.value is Json) add(e.key, object(e.value), false);
    }
    if (status['agents'] == null) {
      for (final e in object(catalog['hosts']).entries) {
        if (!sources.containsKey(e.key) && e.value is Json)
          add(e.key, object(e.value), true);
      }
    }
    return hosts;
  }
}

class DiagnosticSession {
  DiagnosticSession(Json d)
    : key = string(d['key']),
      host = string(d['host']),
      hostRef = _value(d['hostRef']),
      features = strings(d['features']),
      running = d['running'] == true {
    final model = object(d['model']), caps = object(d['capabilities']);
    final ops = object(caps['operations']),
        permissions = object(d['permissions']);
    final provider = string(model['provider_id'], string(model['provider']));
    final label = [
      provider,
      string(model['model_id']),
    ].where((s) => s.isNotEmpty).join(' / ');
    this.model = _value(label);
    final editable = d['mode'] != 'read' && d['offline'] != true;
    bool grant(String name, [Object? fallback]) {
      final enabled = object(ops[name])['enabled'];
      return enabled is bool
          ? enabled
          : fallback is bool
          ? fallback
          : features.contains(name);
    }

    final flags = {
      'commands': caps['commands'] == true,
      'files': caps['files'] == true,
      'changes': caps['changes'] is bool
          ? caps['changes']
          : grant('changes.summary'),
      'modelSelect': editable && grant('model.select', caps['modelSelect']),
      'reasoningSelect': editable && grant('reasoning.select'),
    };
    fields = {
      'Session ID': _value(d['sessionId']),
      'Binding ID': _value(d['bindingId']),
      'Workspace ID': _value(d['workspaceId']),
      'Mode / Source':
          '${_value(d['mode'])} / ${string(d['source'], 'unknown')}',
      'Model': model['source'] == null
          ? _value(label)
          : '$label (${_value(model['source'])})',
      'Model Scope': _value(d['scopeEffect']),
      'Thinking': _value(d['thinkingLevel']),
      'Permissions': d['permissions'] == null
          ? '宿主不支持'
          : '${_value(permissions['current'])} (live=${permissions['live'] == true})',
      'Capabilities': flags.entries
          .map((e) => '${e.key}=${e.value}')
          .join('  '),
      'Queue State':
          '${_value(d['queueStatus'])} · active=${objects(d['queue']).length} · expired=${objects(d['expiredQueue']).length}',
      'Active Attempt': _value(d['activeAttemptId']),
      'History Cut': _value(d['cut']),
    };
    final rows = objects(d['rows']);
    for (final row in rows.reversed) {
      if (row['kind'] != 'gap') continue;
      gapCount++;
      if (gaps.length < 20)
        gaps.add((string(row['code'], 'gap'), _value(row['cursor'])));
    }
    final telemetry = object(d['telemetry']);
    if (telemetry['active'] is Json)
      timing.add(_timing(object(telemetry['active']), active: true));
    for (final entry in objects(telemetry['recent']).reversed) {
      timing.add(_timing(entry));
    }
  }
  final String key, host, hostRef;
  late final String model;
  final bool running;
  final List<String> features;
  late final Map<String, String> fields;
  int gapCount = 0;
  final gaps = <(String, String)>[];
  final timing = <List<String>>[];
  static List<String> _timing(Json e, {bool active = false}) {
    final id = string(e['requestId']),
        first = e['firstDeltaAt'],
        start = e['submitAt'];
    return [
      _value(id.length > 8 ? id.substring(0, 8) : id),
      _value(e['mode']),
      first is num &&
              start is num &&
              first.isFinite &&
              start.isFinite &&
              first >= start
          ? '${first - start} ms'
          : '—',
      integer(e['deltaCount']).toString(),
      integer(e['totalChars']).toString(),
      active ? 'streaming' : _value(e['settledBy']),
    ];
  }
}

class InboxFile {
  InboxFile._(this.file, this.selected, this.blockReason);
  final ComposerAttachment file;
  final bool selected;
  final String? blockReason;
  String get id => file.id;
  String get detail => [
    file.kind == 'image' ? '图片' : '文件',
    if (file.size.isNotEmpty) file.size,
  ].join(' · ');
  static List<InboxFile> project(
    List<Json> inbox,
    Set<String> selected,
    Json? session,
  ) {
    final seen = <String>{};
    final files = inbox
        .map(ComposerAttachment.fromJson)
        .where((f) => f.id.isNotEmpty && seen.add(f.id))
        .toList();
    final chosen = files.where((f) => selected.contains(f.id)).toList();
    final policy = AttachmentPolicy.fromSnapshot(
      object(session?['attachmentPolicy']),
      session?['imageInputDisabled'] == true,
    );
    String? blocked(ComposerAttachment file) {
      if (selected.contains(file.id)) return null;
      if (session == null ||
          session['mode'] == 'read' ||
          session['offline'] == true)
        return '当前会话为只读。';
      if (session['running'] == true) return '请等待当前任务结束。';
      if (selected.length >= 8) return '每轮最多 8 个附件，请减少选择。';
      return policy.errorFor([...chosen, file]);
    }

    return [
      for (final file in files)
        InboxFile._(file, selected.contains(file.id), blocked(file)),
    ];
  }
}
