import '../design/components.dart';
import 'settings_data.dart';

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

class SettingsPageInfo {
  const SettingsPageInfo(
    this.id,
    this.title,
    this.description,
    this.icon,
    this.groups, {
    this.keywords = '',
    this.app = false,
  });
  final String id, title, description, keywords;
  final IconData icon;
  final bool app;
  final Map<String, List<SettingSpec>> groups;
}

const _appearance = SettingsPageInfo(
  'appearance',
  '外观',
  '调整这台设备上的配色和阅读体验。',
  LucideIcons.sun,
  {
    '主题': [
      SettingSpec('mode', '颜色模式', '', '亮色 暗色 夜间 跟随系统 浅色 深色'),
      SettingSpec(
        'preset',
        '主题预设',
        '切换预设将重置浅色和深色配色。',
        'Rovewire 中性灰 青碧 暖灰 冷灰 钛灰与黄 黄色',
      ),
      SettingSpec('contrast', '高对比度模式', '让文字、图标和控件更易辨别。', '无障碍'),
    ],
    '自定义配色': [
      SettingSpec('accent', '强调色', '', '自定义颜色 色值 主题色'),
      SettingSpec('background', '背景', '', '自定义颜色 色值 背景色'),
      SettingSpec('foreground', '前景', '', '自定义颜色 色值 前景色'),
    ],
    '文字与布局': [
      SettingSpec('font', '字体', '选择界面和对话正文的字体。', '系统字体 衬线'),
      SettingSpec('size', '字号', '调整正文大小，界面文字会一同缩放。', '字体大小'),
      SettingSpec('monoFont', '等宽字体', '用于代码块和命令输出，未安装时使用本机字体。', '代码 终端'),
      SettingSpec('density', '界面密度', '调整列表与控件间距。', '紧凑 宽松'),
      SettingSpec('width', '对话正文宽度', '同时调整对话内容和输入框的最大宽度。', '阅读宽度'),
      SettingSpec('zoom', '界面缩放', '调整这台设备上的工作台显示比例。', '放大 缩小 重置'),
    ],
    '动态效果': [
      SettingSpec('motion', '动画强度', '调整页面切换和控件反馈的节奏。', '动效'),
      SettingSpec('reduced', '减少动态效果', '关闭页面滑动和大部分动画。', '动效 无障碍'),
    ],
    '主题管理': [
      SettingSpec('snapshot', '保存与恢复', '在这台设备保留一份当前外观，方便稍后恢复。', '备份'),
      SettingSpec('transfer', '导入与导出', '用 JSON 文件在设备之间传递外观设置。', '主题文件'),
      SettingSpec('reset', '恢复默认外观', '保留已保存的主题。', '重置'),
    ],
  },
  app: true,
);

List<SettingsPageInfo> pagesFor(
  SettingsData data, {
  required bool desktop,
  required bool canExit,
  required bool apple,
  required bool manage,
  required bool pairing,
}) {
  final c = manage ? data.connections : null;
  final peer = data.lan?.peer;
  final env = data.environment;
  final mod = apple ? '⌘' : 'Ctrl';
  final selected =
      c?.installations.where((r) => r.selected && c.selected(r.agent) == r) ??
      const [];
  final words = [
    if (c != null) '连接管理 手动添加 扫描 忽略 恢复 离线导入 同步工作区',
    if (selected.any((r) => r.enabled == true)) '停用',
    if (selected.any((r) => r.canEnable)) '启用',
  ];
  final updates = [
    '检查 安装 下载 版本 重试',
    if (c != null && c.adapters.any((a) => c.selected(a.id) != null)) '移除适配器',
    if (c != null &&
        c.adapters.any((a) => a.canRollback && c.selected(a.id) != null))
      '回滚',
  ];
  return [
    SettingsPageInfo(
      'general',
      '常规',
      '管理工作台偏好和本机服务',
      LucideIcons.slidersHorizontal,
      {
        '工作台': [
          const SettingSpec(
            'grouping',
            '会话列表分组',
            '选择侧栏中工作区和 Agent 的排列方式。',
            '排序 导航',
          ),
          const SettingSpec('files', '文件收发箱', '查看、上传或另存本地文件。', '附件 下载'),
          if (desktop)
            const SettingSpec(
              'closeBehavior',
              '关闭窗口时',
              '可以随时更改这台设备的关闭方式。',
              '每次询问 收进托盘 直接退出',
            ),
        ],
        '本机服务': [
          SettingSpec(
            'diagnostics',
            '连接与诊断',
            env.isEmpty ? '检查运行环境和会话状态。' : env,
            '设备 系统 操作系统 平台 运行环境 协议 日志 网关 Agent',
          ),
          if (canExit)
            const SettingSpec('exit', '退出 Rovewire', '停止本机服务和正在运行的任务。', '关闭'),
        ],
      },
      app: true,
    ),
    _appearance,
    if (desktop)
      const SettingsPageInfo(
        'notifications',
        '消息与通知',
        '选择何时在这台电脑上接收提醒。',
        LucideIcons.bell,
        {
          '桌面通知': [
            SettingSpec(
              'agentCompletionNotification',
              'Agent 工作完成',
              '选择“经常通知”时，无论窗口是否有焦点都会提醒。',
              '仅非焦点通知 不通知 任务完成',
            ),
          ],
        },
        app: true,
      ),
    SettingsPageInfo(
      'shortcuts',
      '快捷键',
      '使用键盘浏览工作台和编辑消息',
      LucideIcons.keyboard,
      {
        '导航': [
          SettingSpec('settings', '打开设置', '', '', [mod, ',']),
          SettingSpec('search', '搜索会话或设置', '', '', [mod, 'K']),
          SettingSpec('sidebar', '展开或收起桌面侧栏', '', '', [mod, 'B']),
          const SettingSpec('back', '关闭当前菜单或返回上一级', '', '', ['Esc']),
        ],
        '消息': const [
          SettingSpec('send', '发送消息', '', '', ['Enter']),
          SettingSpec('newline', '换行', '', '', ['Shift', 'Enter']),
          SettingSpec('commands', '选择命令', '', '', ['/']),
          SettingSpec('mention', '查找可引用的文件或会话', '', '', ['@']),
        ],
      },
      app: true,
    ),
    if (c != null)
      const SettingsPageInfo(
        'workspaces',
        '工作区',
        '管理本机 Agent 可访问的目录',
        LucideIcons.folder,
        {
          '已授权工作区': [
            SettingSpec('add', '目录授权', '移除授权后会保留原文件和会话。', '添加工作区 文件夹 撤销 移除'),
          ],
        },
      ),
    if (c != null || data.hosts.isNotEmpty)
      SettingsPageInfo(
        'agents',
        'Agent 与连接',
        c != null
            ? '连接本机 Agent 后，可以同步工作区。已连接的 Agent 可读写导入的目录。'
            : '查看工作台当前可用的 Agent 和连接状态。',
        LucideIcons.share2,
        {},
        keywords: words.join(' '),
      ),
    if (pairing && data.lan != null)
      SettingsPageInfo(
        'pairing',
        '配对与连接',
        '每台电脑只能配对一台设备。',
        LucideIcons.shield,
        {
          if (peer == null)
            '局域网配对': const [
              SettingSpec(
                'discover',
                '作为控制端',
                '自动查找同一局域网内正在显示配对信息的电脑。',
                '连接其他电脑 发现设备 输入配对码',
              ),
              SettingSpec(
                'invite',
                '允许其他电脑连接本机',
                '请先核对设备，再选择允许对方访问的工作区。',
                '被控端 配对码 配对信息 二维码 授权',
              ),
            ]
          else
            '已配对设备': [
              SettingSpec('peer', peer.name, peer.detail, '设备 连接状态 断开 重试'),
              SettingSpec(
                'grants',
                '已授权工作区',
                peer.shares.isEmpty
                    ? '暂无授权'
                    : peer.shares.map((s) => s.name).join('、'),
                peer.host ? '调整授权' : '',
              ),
              SettingSpec('unpair', '配对关系', peer.description, '解除配对'),
            ],
        },
        keywords: '局域网 电脑 设备',
      ),
    if (c?.hasAdapters == true)
      SettingsPageInfo(
        'adapters',
        '适配器更新',
        '更新将在下次连接时生效，当前会话可继续使用。',
        LucideIcons.refreshCw,
        {},
        keywords: updates.join(' '),
      ),
  ];
}

typedef SettingsHit = ({SettingsPageInfo page, SettingSpec? item});
String _normalize(String value) => String.fromCharCodes(
  value.runes.map((c) => c >= 0xff01 && c <= 0xff5e ? c - 0xfee0 : c),
).trim().toLowerCase();

List<SettingsHit> searchPages(List<SettingsPageInfo> pages, String input) {
  final query = _normalize(input);
  final main = <SettingsHit>[], secondary = <SettingsHit>[];
  final words = query.split(RegExp(r'\s+'));
  for (final page in pages) {
    final title = _normalize(page.title), keywords = _normalize(page.keywords);
    if (query.isEmpty ||
        words.every(
          (word) => title.contains(word) || keywords.contains(word),
        )) {
      main.add((page: page, item: null));
    }
    if (query.isEmpty) continue;
    for (final group in page.groups.entries) {
      for (final row in group.value) {
        final label = _normalize(row.label);
        final details = _normalize(
          [label, row.note, row.keywords, group.key, ...row.keys].join(' '),
        );
        if (words.any(details.contains) &&
            words.every((w) => title.contains(w) || details.contains(w))) {
          (words.every(label.contains) ? main : secondary).add((
            page: page,
            item: row,
          ));
        }
      }
    }
  }
  return [...main, ...secondary];
}
