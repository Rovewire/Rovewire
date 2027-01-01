import '../core/json.dart';
import '../design/components.dart';
import 'actions.dart';
import 'controls.dart';
import 'pairing_controls.dart';
import 'pairing_data.dart';
import 'settings_data.dart';

const mergeWarning =
    '两个网络将永久合为一个。已有和未来共享、远端新建工作区等危险权限会向合并后的成员开放，同一设备沿用较高权限。只从一侧移除的设备可能重新获得访问权。所有成员均可移除其他成员，离线设备还可能有未同步的授权。';

String networkLabel(Json network) =>
    '${string(network['name'], '我的设备')} · ${string(network['id']).split('-').first}';

class PermissionEditor extends StatefulWidget {
  const PermissionEditor({
    super.key,
    required this.initial,
    required this.choices,
    required this.canHost,
    required this.onSave,
    required this.label,
    this.allowMerge = false,
  });
  final Json initial;
  final List<Share> choices;
  final bool canHost, allowMerge;
  final void Function(Json, bool) onSave;
  final String label;
  @override
  State<PermissionEditor> createState() => _PermissionEditorState();
}

class _PermissionEditorState extends State<PermissionEditor> {
  late bool serve = widget.canHost && widget.initial['serve'] != false;
  late bool control = widget.initial['control'] != false;
  late String mode = string(widget.initial['mode'], 'none');
  late final selected = Share.list(
    widget.initial['workspaces'],
  ).map((w) => w.id).toSet();
  bool merge = false;

  Widget toggle(String title, String text, bool value, VoidCallback change) =>
      SettingRow(
        title,
        text,
        Tick(
          selected: value,
          label: title,
          switchStyle: true,
          onTap: () => setState(change),
        ),
      );

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      toggle(
        '允许控制其他设备',
        '关闭后隐藏远程对话，其他设备上的任务继续。',
        control,
        () => control = !control,
      ),
      if (widget.canHost) ...[
        toggle(
          '允许本设备被控',
          '仅开放下方明确共享的工作区。本机使用不受影响。',
          serve,
          () => serve = !serve,
        ),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            for (final item in const {
              'none': '不共享',
              'partial': '部分共享',
              'all': '全部共享',
            }.entries)
              RwButton(
                label: item.value,
                primary: mode == item.key,
                onPressed: () => setState(() => mode = item.key),
              ),
          ],
        ),
        if (mode == 'partial')
          GrantPicker(
            widget.choices,
            selected,
            (id) => setState(() {
              if (!selected.remove(id)) selected.add(id);
            }),
          ),
        if (mode == 'all') const Detail('当前和以后在本机新增的所有工作区，包括已有和后续对话，都会向本网络开放。'),
        if (mode == 'partial') const Detail('选中项目的已有和后续原生对话都会共享。'),
        if (mode != 'all' && widget.initial['register'] == true)
          const Detail('取消全部共享会重置危险选项。', error: true),
      ],
      if (widget.allowMerge)
        toggle(
          '是否整合设备网络',
          '不勾选会保留两个独立网络，加入后只连接新网络。本机任务默认继续。',
          merge,
          () => merge = !merge,
        ),
      if (merge) const Detail(mergeWarning, error: true),
      Align(
        alignment: Alignment.centerRight,
        child: RwButton(
          label: widget.label,
          primary: true,
          onPressed: () => widget.onSave({
            'control': control,
            'serve': serve,
            'mode': widget.canHost ? mode : 'none',
            'workspaces': mode == 'partial' ? selected.toList() : <String>[],
          }, merge),
        ),
      ),
    ],
  );
}

class NetworkControls extends StatefulWidget {
  const NetworkControls({
    super.key,
    required this.data,
    required this.onAction,
    required this.disabled,
  });
  final SettingsData data;
  final SettingsAction onAction;
  final bool disabled;
  @override
  State<NetworkControls> createState() => _NetworkControlsState();
}

class _NetworkControlsState extends State<NetworkControls> {
  final prompt = SettingsPrompt();
  LanData get lan => widget.data.lan!;
  bool danger = false, busy = false;
  String notice = '';
  List<Share>? options;
  bool get locked => busy || widget.disabled;
  @override
  void dispose() {
    prompt.dismiss();
    super.dispose();
  }

  Future<void> manageStorage() async {
    final revision = lan.revision;
    try {
      final reply = await invoke(widget.onAction, 'pairing', {
        'action': 'storage',
        'revision': revision,
      });
      if (!mounted || lan.revision != revision) return;
      final entries = objects(reply['entries']);
      final selected = <String>{};
      final clear = await prompt.show<bool>(
        context,
        '远程聊天记录',
        (ctx) => StatefulBuilder(
          builder: (ctx, update) {
            return Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const Detail('仅清理当前网络在本机的近期缓存。原始记录、草稿与运行中的任务不受影响。再次打开时可重新同步。'),
                if (entries.isEmpty) const Detail('没有缓存的对话。'),
                for (final d in lan.peers)
                  for (final e in entries.where((e) => e['owner'] == d.id))
                    SettingRow(
                      string(e['title'], '近期对话'),
                      '${d.name} · ${d.detail} · ${(integer(e['bytes']) / 1024).ceil()} KB',
                      Tick(
                        label: string(e['title']),
                        selected: selected.contains(e['id']),
                        onTap: () => update(() {
                          if (!selected.remove(e['id']))
                            selected.add(string(e['id']));
                        }),
                      ),
                    ),
                Wrap(
                  spacing: 8,
                  children: [
                    RwButton(
                      label: '全选',
                      onPressed: () => update(
                        () => selected.addAll(
                          entries.map((e) => string(e['id'])),
                        ),
                      ),
                    ),
                    RwButton(
                      label: '清理所选',
                      danger: true,
                      onPressed: selected.isEmpty
                          ? null
                          : () => Navigator.pop(ctx, true),
                    ),
                    RwButton(
                      label: '取消',
                      onPressed: () => Navigator.pop(ctx, false),
                    ),
                  ],
                ),
              ],
            );
          },
        ),
      );
      if (mounted && revision == lan.revision && clear == true)
        await apply('clear', args: {'ids': selected.toList()});
    } catch (e) {
      if (mounted) setState(() => notice = problem(e));
    }
  }

  Future<void> register(PairedDevice d) async {
    final revision = lan.revision;
    String path = '';
    final result = await prompt.show<String>(
      context,
      '在远端登记工作区',
      (ctx) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Detail(
            '${d.name} · ${d.detail}。输入该电脑上已有目录的完整路径，登记后会向当前网络开放该项目和已有对话。',
          ),
          TextField(
            autofocus: true,
            onChanged: (s) => path = s,
            decoration: const InputDecoration(hintText: '目标电脑上的目录'),
          ),
          RwButton(label: '确认登记', onPressed: () => Navigator.pop(ctx, path)),
        ],
      ),
    );
    if (!mounted ||
        revision != lan.revision ||
        result == null ||
        result.isEmpty)
      return;
    await apply('registerWorkspace', args: {'id': d.id, 'path': result});
  }

  Future<void> switchTo(Json target) async {
    final revision = lan.revision;
    try {
      final reply = await invoke(widget.onAction, 'pairing', {
        'action': 'tasks',
      });
      if (!mounted || revision != lan.revision) return;
      final tasks = objects(reply['tasks']);
      final stop = <String>{};
      final proceed = await prompt.show<bool>(
        context,
        '切换到 ${networkLabel(target)}',
        (ctx) => StatefulBuilder(
          builder: (ctx, update) {
            return Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const Detail('本机会在原网络离线并隐藏缓存。本机任务默认继续，其他电脑的任务一律继续。'),
                if (tasks.isNotEmpty)
                  Wrap(
                    spacing: 6,
                    children: [
                      RwButton(
                        label: '全部继续',
                        onPressed: () => update(stop.clear),
                      ),
                      RwButton(
                        label: '全部停止',
                        onPressed: () => update(
                          () => stop.addAll(
                            tasks
                                .where((t) => t['canStop'] == true)
                                .map((t) => string(t['attemptId'])),
                          ),
                        ),
                      ),
                    ],
                  ),
                for (final task in tasks)
                  SettingRow(
                    string(task['title']),
                    task['canStop'] == true ? '勾选后请求停止' : '当前任务暂不支持停止',
                    Tick(
                      selected: stop.contains(task['attemptId']),
                      label: '停止 ${task['title']}',
                      onTap: task['canStop'] != true
                          ? null
                          : () => update(() {
                              if (!stop.remove(task['attemptId']))
                                stop.add(string(task['attemptId']));
                            }),
                    ),
                  ),
                Wrap(
                  spacing: 8,
                  children: [
                    RwButton(
                      label: '取消',
                      onPressed: () => Navigator.pop(ctx, false),
                    ),
                    RwButton(
                      label: '确认切换',
                      primary: true,
                      onPressed: () => Navigator.pop(ctx, true),
                    ),
                  ],
                ),
              ],
            );
          },
        ),
      );
      if (mounted && proceed == true && revision == lan.revision)
        await apply(
          'switch',
          args: {
            'networkId': target['id'],
            'stop': tasks.where((t) => stop.contains(t['attemptId'])).toList(),
          },
        );
    } catch (e) {
      if (mounted) setState(() => notice = problem(e));
    }
  }

  Future<void> apply(
    String action, {
    Json args = const {},
    String? confirm,
    String? detail,
  }) async {
    if (locked) return;
    final revision = lan.revision;
    setState(() {
      busy = true;
      notice = '';
    });
    try {
      if (confirm != null &&
          !await prompt.confirm(
            context,
            title: confirm,
            detail: detail ?? '',
            message: action == 'merge'
                ? mergeWarning
                : action == 'unpair'
                ? '此设备将失去整个当前网络的访问权限。恢复访问需重新配对。'
                : action == 'danger'
                ? '当前网络中可控制本机的设备将能选择本机目录并登记工作区，其中已有和后续原生对话也会开放。系统和 Agent 原有权限继续生效。'
                : '本机将在原网络离线，保留并隐藏原网络的缓存。其他电脑执行的任务继续。',
            action: confirm,
          ))
        return;
      if (!mounted || widget.disabled || lan.revision != revision) return;
      final result = await invoke(widget.onAction, 'pairing', {
        'action': action,
        'revision': revision,
        ...args,
      });
      if (!mounted) return;
      if (action == 'inspect') {
        if (result['revision'] != revision) {
          notice = '授权已变化，请重新检查。';
          return;
        }
        options = Share.list(result['workspaces']);
      } else {
        options = null;
        danger = false;
      }
    } catch (e) {
      notice = problem(e);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final g = lan.networks.first, p = lan.permissions;
    final enabled = p['register'] == true;
    if (danger)
      return Section('危险选项', [
        SettingRow(
          lan.local.name,
          networkLabel(g),
          RwButton(
            label: '返回',
            onPressed: () => setState(() => danger = false),
          ),
        ),
        SettingRow(
          '允许远端选择目录并新建或登记工作区',
          '新工作区自动共享。关闭后不会移除已登记项目。',
          Tick(
            label: '允许远端新建工作区',
            selected: enabled,
            switchStyle: true,
            onTap: locked
                ? null
                : () => apply(
                    'danger',
                    args: {'register': !enabled},
                    confirm: enabled ? null : '确认开放',
                    detail: networkLabel(g),
                  ),
          ),
        ),
        if (notice.isNotEmpty) Detail(notice, error: true),
      ]);
    return Section('设备与连接权限', [
      for (final t in lan.stoppingTasks)
        Detail('${t['title']} · 停止结果未确认', error: true),
      SettingRow(
        '远程聊天记录',
        '管理当前网络保存在本机的近期对话。',
        RwButton(label: '管理缓存', onPressed: locked ? null : manageStorage),
      ),
      SettingRow(
        networkLabel(g),
        '当前网络 · ${integer(g['count'])} 台设备',
        RwButton(
          label: options == null ? '调整授权' : '取消调整',
          onPressed: locked
              ? null
              : () => options == null
                    ? apply('inspect')
                    : setState(() => options = null),
        ),
      ),
      if (options != null)
        PermissionEditor(
          initial: p,
          choices: options!,
          canHost: widget.data.management != null,
          label: '保存授权',
          onSave: (value, _) => apply('permissions', args: value),
        ),
      if (p['mode'] == 'all' && options == null)
        SettingRow(
          '危险选项',
          enabled ? '已启用远端新建工作区' : '未启用',
          RwButton(
            label: '查看选项',
            onPressed: locked ? null : () => setState(() => danger = true),
          ),
        ),
      if (notice.isNotEmpty) Detail(notice, error: true),
      for (final d in lan.peers)
        SettingRow(
          d.name,
          '${d.detail} · ${d.status(((d.nextRetryAt - DateTime.now().millisecondsSinceEpoch) / 1000).ceil())}',
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              RwButton(
                label: d.canDisconnect
                    ? '断开'
                    : d.state == 'paused'
                    ? '恢复连接'
                    : d.available
                    ? '连接'
                    : '重试',
                onPressed: locked
                    ? null
                    : () => apply(
                        d.canDisconnect ? 'disconnect' : 'retry',
                        args: {'id': d.id},
                      ),
              ),
              if (d.canRegister && d.state == 'connected')
                RwButton(
                  label: '登记工作区',
                  onPressed: locked ? null : () => register(d),
                ),
              RwButton(
                label: '移除',
                danger: true,
                onPressed: locked
                    ? null
                    : () => apply(
                        'unpair',
                        args: {'id': d.id},
                        confirm: '移除设备',
                        detail: '${d.name} · ${d.detail}',
                      ),
              ),
            ],
          ),
          narrowStack: true,
        ),
      for (final n in lan.networks.skip(1))
        SettingRow(
          networkLabel(n),
          '未连接 · ${integer(n['count'])} 台设备',
          Wrap(
            spacing: 6,
            children: [
              RwButton(
                label: '切换',
                onPressed: locked ? null : () => switchTo(n),
              ),
              RwButton(
                label: '整合',
                onPressed: locked
                    ? null
                    : () => apply(
                        'merge',
                        args: {'networkId': n['id']},
                        confirm: '确认整合',
                        detail: '${networkLabel(g)} + ${networkLabel(n)}',
                      ),
              ),
            ],
          ),
          narrowStack: true,
        ),
    ]);
  }
}
