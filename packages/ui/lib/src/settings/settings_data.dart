import 'package:flutter/widgets.dart';
import '../core/json.dart';
import '../design/appearance_data.dart';
import 'diagnostic_data.dart';
import 'pairing_data.dart';

typedef SettingsAction = Future<Json> Function(String op, Json payload);

class SettingSpec {
  const SettingSpec(
    this.id,
    this.label, [
    this.note = '',
    this.keywords = '',
    this.keys = const [],
  ]);
  final String id, label, note, keywords;
  final List<String> keys;
}

typedef SettingsPane =
    Widget Function(
      SettingsPageInfo page,
      SettingsData data,
      SettingsAction action,
      Widget Function(SettingSpec, Widget) anchor,
    );

class SettingsPageInfo {
  const SettingsPageInfo(
    this.id,
    this.title,
    this.description,
    this.icon,
    this.groups, {
    this.keywords = '',
    this.app = false,
    this.pane,
  });
  final String id, title, description, keywords;
  final IconData icon;
  final bool app;
  final SettingsPane? pane;
  final Map<String, List<SettingSpec>> groups;
}

/// A full client supplies a projection of the current service snapshot.
/// Absent modules contribute neither pages nor actions to the workbench.
typedef AgentManagementFactory = AgentManagement Function(Json status);
typedef AgentOverview = ({
  String message,
  bool error,
  Map<String, String>? available,
});

abstract interface class AgentManagement {
  bool get canManageDirectories;
  List<SettingsPageInfo> pages(SettingsData data);
  Widget onboarding(
    SettingsData data,
    SettingsAction action,
    VoidCallback close,
  );
  AgentOverview overview(SettingsData data);
}

const groupings = {
  'workspace': '工作区 → 会话',
  'workspace-agent': '工作区 → Agent → 会话',
  'agent-workspace': 'Agent → 工作区 → 会话',
};
const closeBehaviors = {'ask': '每次询问', 'tray': '收进托盘', 'exit': '直接退出'};
const agentCompletionNotifications = {
  'always': '经常通知',
  'unfocused': '仅非焦点通知',
  'never': '不通知',
};

/// A single projection of authorized status and device-local preferences.
/// Raw gateway responses and session content never reach the controls.
class SettingsData {
  SettingsData.fromJson(
    Json status,
    Json catalog,
    Json preferences, {
    AgentManagementFactory? localAgents,
    this.connected = true,
    this.sessionReady = true,
    this.workspaceBusy = false,
    this.catalogError = false,
    Json? session,
    List<Json> inbox = const [],
    Iterable<String> selectedFiles = const [],
    this.uploading = false,
    this.deliveryStatus = '',
    this.channelLabel = 'SSE',
    this.bindingReady = true,
  }) : instance = string(status['instance']),
       ready = status['ready'] == true,
       hasStatus = status.isNotEmpty,
       gateway = string(
         object(status['gateway'])['state'],
         status['gateway'] == 'connected' ? 'ready' : '',
       ),
       gatewayError = string(object(status['gateway'])['error']),
       environment = environmentLabel(
         string(status['environment'], string(catalog['environment'])),
       ),
       management = localAgents?.call(status),
       lan = LanData.fromStatus(status),
       hosts = DiagnosticHost.project(status, catalog),
       model = string(status['model']),
       current = session == null || session.isEmpty
           ? null
           : DiagnosticSession(session),
       files = InboxFile.project(inbox, selectedFiles.toSet(), session),
       theme = ThemeProfile.preferences(preferences),
       savedTheme = ThemeProfile.parse(object(preferences['savedTheme'])),
       grouping = groupings.containsKey(preferences['grouping'])
           ? string(preferences['grouping'])
           : 'workspace',
       closeBehavior = closeBehaviors.containsKey(preferences['closeBehavior'])
           ? string(preferences['closeBehavior'])
           : 'ask',
       agentCompletionNotification =
           agentCompletionNotifications.containsKey(
             preferences['agentCompletionNotification'],
           )
           ? string(preferences['agentCompletionNotification'])
           : 'unfocused',
       zoom = _zoom(preferences['zoom']);

  final String instance,
      gateway,
      gatewayError,
      environment,
      model,
      grouping,
      closeBehavior,
      agentCompletionNotification,
      channelLabel,
      deliveryStatus;
  final bool ready,
      hasStatus,
      connected,
      sessionReady,
      workspaceBusy,
      catalogError,
      uploading,
      bindingReady;
  final double zoom;
  final AgentManagement? management;
  final LanData? lan;
  final List<DiagnosticHost> hosts;
  final DiagnosticSession? current;
  final List<InboxFile> files;
  final ThemeProfile theme;
  final ThemeProfile? savedTheme;

  static double _zoom(Object? scale) =>
      scale is num && scale.isFinite ? scale.clamp(.8, 1.5).toDouble() : 1;
  bool get online => connected && sessionReady && ready && gateway != 'error';
  bool get canManageDirectories =>
      online && !workspaceBusy && management?.canManageDirectories == true;
  String get summary {
    if (!hasStatus) return '正在连接';
    if (gateway == 'starting') return '正在启动';
    if (gateway != 'ready') return '本机服务不可用';
    if (!connected || !sessionReady) return '正在重连';
    if (hosts.isEmpty) return catalogError ? '无法读取接入信息' : '暂无 Agent';
    return '${hosts.where((h) => h.connected).length}/${hosts.length} 已连接';
  }
}
