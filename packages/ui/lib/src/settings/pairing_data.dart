import '../core/json.dart';
import 'diagnostic_data.dart' show environmentLabel;

class Device {
  Device(Json data)
    : id = string(data['id']),
      name = string(data['name'], '未命名设备'),
      platform = environmentLabel(string(data['platform']));
  final String id, name, platform;
  (String, String, String) get identity => (id, name, platform);
  String get detail => [
    if (platform.isNotEmpty) platform,
    id.length <= 16
        ? id
        : '${id.substring(0, 4)}…${id.substring(id.length - 4)}',
  ].join(' · ');
}

class Share {
  Share(Json row) : id = string(row['id']), name = string(row['name']);
  final String id, name;
  static List<Share> list(Object? raw) {
    final choices = objects(raw).map(Share.new).toList();
    final seen = <String>{};
    return choices
        .where((s) => s.id.isNotEmpty && s.name.isNotEmpty && seen.add(s.id))
        .toList();
  }
}

class PairedDevice extends Device {
  PairedDevice(Json data)
    : available = data['available'] == true,
      canRegister = data['canRegister'] == true,
      role = string(data['role']),
      revision = string(data['revision']),
      state = string(data['state']),
      attempt = integer(data['attempt']),
      nextRetryAt = integer(data['nextRetryAt']),
      listening = data['listening'] != false,
      shares = Share.list(data['workspaces']),
      super(data);
  final String role, revision, state;
  final int attempt, nextRetryAt;
  final bool listening, canRegister, available;
  final List<Share> shares;
  bool get host => role == 'host';
  bool get canDisconnect =>
      const {'connected', 'connecting', 'retrying'}.contains(state);
  String get description => switch (state) {
    'connecting' => '正在连接已配对的电脑。',
    'connected' => '断开连接会保留配对记录和工作区授权。',
    'retrying' => '重试间隔逐次延长，最多自动重试 5 次。',
    'exhausted' => listening ? '已停止自动重试，仍可接听对方的连接。' : '已停止自动重试，正在恢复本机监听。',
    'paused' => '已手动断开，配对记录和工作区授权仍然保留。',
    _ => '请确认两台电脑在同一局域网内，然后重试。',
  };
  String status(int seconds) {
    final retry = attempt > 0 ? '第 $attempt / 5 次' : '自动';
    return switch (state) {
      'connecting' => '正在连接…',
      'connected' => '已连接',
      'retrying' => seconds > 0 ? '$seconds 秒后进行$retry重试' : '正在进行$retry重试',
      'disconnected' || 'exhausted' when available => '在线，可直连',
      'exhausted' => '已重试 5 次',
      'paused' => '已断开',
      _ => '未连接',
    };
  }
}

class LanData {
  LanData(Json data)
    : multi = data['networks'] is List,
      stoppingTasks = objects(data['stoppingTasks']),
      networks = objects(data['networks']),
      permissions = object(data['permissions']),
      revision = string(data['revision']),
      peers = objects(data['peers']).map(PairedDevice.new).toList(),
      local = Device(object(data['local'])),
      peer = data['peer'] is Json ? PairedDevice(object(data['peer'])) : null,
      error = string(data['error']);
  final bool multi;
  final List<Json> networks, stoppingTasks;
  final List<PairedDevice> peers;
  final Json permissions;
  final String revision;
  final Device local;
  final PairedDevice? peer;
  final String error;
  static LanData? fromStatus(Json status) {
    final lan = LanData(object(status['lan']));
    return lan.local.id.isEmpty ? null : lan;
  }
}

String compactCode(String input) => input.replaceAll(RegExp(r'[\s-]'), '');
bool validCode(String input) => RegExp(r'^[a-zA-Z0-9]{16}$').hasMatch(input);
String groupedCode(String code) =>
    code.replaceAllMapped(RegExp(r'.{4}(?=.)'), (m) => '${m[0]}-');

/// Only retained by the visible pairing pane. No serialization or logging.
class PairingReply extends LanData {
  factory PairingReply(Json data) =>
      PairingReply._(data, object(data['invite']), object(data['pending']));
  PairingReply._(Json data, Json invite, Json approval)
    : review = object(data['joining']),
      merge = string(approval['merge']),
      expiresAt = integer(invite['expiresAt']),
      code = string(invite['code']),
      qr = _matrix(invite['qr']),
      pending = data['pending'] is Json ? Device(approval) : null,
      approvalId = string(approval['approvalId']),
      joining = string(object(data['joining'])['id']),
      workspaces = data['workspaces'] is List
          ? Share.list(data['workspaces'])
          : null,
      discovered = _devices(data),
      super(data);
  final Json review;
  final String merge;
  final int expiresAt;
  final String code, approvalId, joining;
  final Device? pending;
  final List<Share>? workspaces;
  final List<String> qr;
  final List<Device> discovered;
  static List<Device> _devices(Json data) {
    final seen = {'', string(object(data['local'])['id'])};
    return objects(
      data['discovered'],
    ).map(Device.new).where((d) => seen.add(d.id)).toList();
  }

  static List<String> _matrix(Object? value) {
    if (value is! List ||
        value.isEmpty ||
        value.length > 177 ||
        value.any(
          (line) =>
              line is! String ||
              line.length != value.length ||
              line.contains(RegExp('[^01]')),
        ))
      return const [];
    return value.cast<String>().toList(growable: false);
  }
}
