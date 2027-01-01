import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';
import 'settings_data.dart';

Future<Json> invoke(SettingsAction callback, String op, Json body) async {
  final result = await callback(op, body);
  final failure = result['error'];
  final code = string(result['code'], string(object(result['body'])['code']));
  if (failure != null && failure != false ||
      result['ok'] == false ||
      result['status'] == 'error' ||
      code.isNotEmpty) {
    throw ClientFailure(string(failure, string(object(failure)['code'], code)));
  }
  return result;
}

String errorCode(Object error) => switch (error) {
  ClientFailure(:final code) => code,
  String s => s,
  _ => '',
};

/// Messages are local strings. Never surface exception text or provider output.
String problem(Object error) => switch (errorCode(error)) {
  'invalid_code' => '配对码不正确，请核对大小写后重试。',
  'code_expired' => '配对码已过期，请使用对方电脑上显示的新配对码。',
  'denied' => '对方已拒绝配对请求。',
  'disconnected' => '连接已中断，请重新连接。',
  'discovery_unavailable' => '暂时无法查找电脑，请检查局域网连接后重试。',
  'invalid_identity' => '无法核实设备身份，请重新查找电脑。',
  'invite_closed' => '配对信息已关闭，请重新显示配对信息。',
  'pairing_busy' => '已有配对请求正在处理，请稍后再试。',
  'no_workspaces' => '暂无可用工作区，请检查本机的工作区授权。',
  'stale_revision' => '配对或授权已变更，请核对后重试。',
  'peer_unavailable' => '无法连接这台电脑，请确认双方在同一局域网内。',
  'already_paired' => '已有配对设备，请先解除原有配对。',
  'lan_unavailable' => '局域网连接暂不可用，请检查网络后重试。',
  'rate_limited' => '操作过于频繁，请稍后再试。',
  'timeout' => 'Agent 暂时没有响应，请检查连接状态。',
  'auth_timeout' ||
  'unauthorized' ||
  'authentication_required' => '请在本机 Agent 中登录后重试。',
  'credentials_required' => '请检查 Agent 的服务商配置后重试。',
  'permission_denied' => '无法访问，请检查程序和数据目录的权限。',
  'grant_denied' => '当前会话或目录没有所需权限，请重新授权工作区后重试。',
  'bad_ready' => 'Agent 启动未完成，请检查安装版本。',
  'spawn_failed' => '无法启动 Agent，请检查安装路径和执行权限。',
  'adapter_failed' => '适配器未能启动，请检查安装并重新连接。',
  'outcome_unknown' => '暂时无法确认操作结果，请先查看当前进度。',
  'workspace_unavailable' => '目录不可用，请选择有访问权限的项目目录。',
  'workspace_unregistered' => '请在 Agent 中打开此目录后重试。',
  'no_agents' => '请先连接 Agent。',
  'inventory_unavailable' => '未能读取工作区，请检查 Agent 状态后重试。',
  'download_failed' => '下载失败，请检查网络或导入官方离线包。',
  'installation_io' => '无法写入适配器，请检查磁盘空间和目录权限。',
  'picker_failed' => '无法打开系统选择窗口，请重试。',
  'no_file_selected' || 'picker_required' => '未选择文件，请重新选择官方适配器 ZIP。',
  'invalid_index' => '无法验证兼容的适配器版本，请重试或导入官方离线包。',
  'invalid_package' => '安装包校验失败，文件可能已损坏或与当前版本不匹配。请下载对应版本的官方 ZIP。',
  'invalid_host_binary' => '无法识别这个安装，请重新扫描或选择正确的程序文件。',
  'incompatible_kernel' => '当前 Agent 未通过接口检查，请核对所选程序和可用功能。',
  'incompatible_store' => '暂时无法安全读取已有会话，请核对原生数据目录和数据库状态。',
  'wsl_codex_required' =>
    '历史保存在 WSL 中，请通过 ROVEWIRE_WSL_CODEX 指定同一发行版内的 Codex 原生程序路径。',
  'recovery_required' => '连接需要恢复，请退出并重新打开 Rovewire。',
  'release_pending' => '原连接尚未完全断开，请在状态刷新后再试。',
  'stale_generation' => '所选安装已更改，请重新选择。',
  'session_busy' || 'store_busy' || 'backpressure' => '工作台正忙，请稍后重试。',
  'session_required' => '正在连接本机服务，请稍候。',
  'unsupported_capability' => '当前 Agent 不支持此操作。',
  'not_found' => '未找到对应内容，请重新选择。',
  'payload_too_large' => '内容过大，请分次提交。',
  'invalid_settings' => '设置无效，请检查后重试。',
  'invalid_request' => '无法处理本次操作，请检查所选内容。',
  'http_error' => '暂时无法连接本机服务，请检查连接状态。',
  'cancelled' => '操作已取消。',
  'wait_confirmation' => '有任务正在运行，结束后可以继续。',
  'not_installed' => '未找到适配器，请重新连接或导入离线包。',
  'gateway_unavailable' => '本机服务不可用，请重新打开 Rovewire。',
  'gateway_missing' => '本机服务缺少必要文件，请重新安装 Rovewire。',
  'incompatible_gateway' => '本机服务版本不兼容，请更新 Rovewire。',
  _ => '无法完成操作，请稍后重试。',
};

String removalResult(Json result) {
  if (result['cache'] == 'unsupported') return '已移除适配器。当前启动器不支持清理缓存。';
  final count = integer(result['removed']);
  return '已移除适配器${count > 0 ? '，已清理 $count 个缓存包' : ''}。${result['cache'] == 'retained' ? '部分缓存已保留。' : ''}';
}
