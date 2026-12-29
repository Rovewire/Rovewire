import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'window_channel.dart';

class ExitImpact {
  const ExitImpact({
    required this.tasks,
    required this.pending,
    required this.online,
    required this.known,
  });
  final int tasks, pending, online;
  final bool known;
  bool get risk => !known || tasks > 0 || pending > 0;
  static Future<ExitImpact> read(WorkbenchRuntime runtime) async {
    Json impact = const {};
    try {
      final raw = await runtime.directory.api.status().timeout(
        const Duration(seconds: 2),
      );
      // A restarting gateway can report zero before its hosts are restored.
      // Treat that interval as unknown even when the user saved direct exit.
      if (raw['ready'] == true && object(raw['gateway'])['state'] == 'ready') {
        impact = object(raw['exitImpact']);
      }
    } catch (_) {
      // A missing report must never be interpreted as an idle host.
    }
    final tasks = runtime.tasks.value;
    final jobs = objects(
      tasks?['jobs'],
    ).where((e) => const {'running', 'stopping'}.contains(e['state'])).length;
    return ExitImpact(
      tasks: integer(impact['activeTasks']) + jobs,
      pending: integer(impact['pending']) + (runtime.sessions.busy ? 1 : 0),
      online: integer(impact['onlineDevices']),
      known: const [
        'activeTasks',
        'pending',
        'onlineDevices',
      ].every((k) => impact[k] is int && (impact[k] as int) >= 0),
    );
  }
}

typedef CloseChoice = ({String action, bool remember});
const cancelChoice = (action: 'cancel', remember: false);

String closePolicy(CloseRequest request, String preference, ExitImpact impact) {
  if (request.source == 'window') {
    if (preference == 'tray') return 'tray';
    if (preference != 'exit') return 'ask';
  }
  return impact.risk ? 'confirm' : 'exit';
}

Future<CloseChoice> chooseClose(
  BuildContext context,
  ExitImpact impact,
  String kind,
) async {
  final ask = kind == 'ask', fallback = kind == 'fallback';
  final title = ask
      ? '关闭 Rovewire？'
      : fallback
      ? '暂时无法收进托盘'
      : impact.known
      ? '退出将中断任务'
      : '无法确认任务状态';
  var remember = false;
  final choice = await showSheet<CloseChoice>(
    context,
    title: title,
    width: 392,
    builder: (ctx) => StatefulBuilder(
      builder: (ctx, update) {
        final t = ctx.rw;
        void finish(String action) => Navigator.of(ctx).pop((
          action: action,
          remember: ask && remember && action != 'cancel',
        ));
        final activity = [
          if (impact.tasks > 0) '${impact.tasks} 个任务正在运行',
          if (impact.pending > 0) '${impact.pending} 项待处理',
          if (impact.online > 0) '${impact.online} 台设备在线',
        ];
        final explanation = !impact.known
            ? '无法核实任务状态，退出可能中断任务。'
            : activity.join('，');
        final exitNote = impact.risk
            ? '停止本机服务，进行中的任务会中断'
            : impact.online > 0
            ? '停止本机服务，设备将断开连接'
            : '停止本机服务并关闭应用';

        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (explanation.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Text(
                  explanation,
                  style: TextStyle(
                    fontSize: t.uiSize,
                    color: impact.risk ? t.warn : t.secondary,
                    height: 1.45,
                  ),
                ),
              ),
            if (ask || fallback) ...[
              _CloseAction(
                icon: fallback
                    ? LucideIcons.minus
                    : LucideIcons.arrowDownToLine,
                title: fallback ? '最小化' : '收进托盘',
                description: fallback ? '在任务栏保留窗口，任务继续运行' : '在后台继续运行，保留设备连接',
                onPressed: () => finish(fallback ? 'minimize' : 'tray'),
                preferred: true,
              ),
              const SizedBox(height: 6),
              _CloseAction(
                icon: LucideIcons.power,
                title: '直接退出',
                description: exitNote,
                onPressed: () => finish('exit'),
              ),
              const SizedBox(height: 14),
              Container(height: 1, color: t.border),
            ] else
              Text(
                impact.online > 0 ? '退出后任务会中断，在线设备会断开连接。' : '退出后，本机服务将停止。',
                style: TextStyle(
                  color: t.secondary,
                  height: 1.5,
                  fontSize: t.uiSize,
                ),
              ),
            const SizedBox(height: 12),
            Row(
              children: [
                if (ask)
                  Expanded(
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Semantics(
                        checked: remember,
                        child: RwAction(
                          onPressed: () => update(() => remember = !remember),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 3,
                              vertical: 6,
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(
                                  remember
                                      ? LucideIcons.squareCheck
                                      : LucideIcons.square,
                                  size: 15,
                                  color: remember
                                      ? t.accentBright
                                      : t.secondary,
                                ),
                                const SizedBox(width: 7),
                                Flexible(
                                  child: Text(
                                    '记住我的选择',
                                    style: TextStyle(
                                      fontSize: t.uiSize - 1,
                                      color: t.secondary,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  )
                else
                  const Spacer(),
                RwButton(
                  label: '取消',
                  autofocus: true,
                  compact: true,
                  onPressed: () => finish('cancel'),
                ),
                if (!ask && !fallback) ...[
                  const SizedBox(width: 8),
                  RwButton(
                    label: '仍然退出',
                    danger: true,
                    primary: true,
                    compact: true,
                    onPressed: () => finish('exit'),
                  ),
                ],
              ],
            ),
          ],
        );
      },
    ),
  );
  return choice ?? cancelChoice;
}

class _CloseAction extends StatelessWidget {
  const _CloseAction({
    required this.icon,
    required this.title,
    required this.description,
    required this.onPressed,
    this.preferred = false,
  });
  final IconData icon;
  final String title, description;
  final VoidCallback onPressed;
  final bool preferred;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return RwAction(
      onPressed: onPressed,
      scale: false,
      radius: 10,
      background: preferred ? t.accentSoft : t.l2,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        child: Row(
          children: [
            Icon(
              icon,
              size: 19,
              color: preferred ? t.accentBright : t.secondary,
            ),
            const SizedBox(width: 13),
            Expanded(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: TextStyle(
                      fontSize: t.uiSize,
                      fontWeight: FontWeight.w600,
                      color: t.text,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    description,
                    style: TextStyle(
                      fontSize: t.captionSize,
                      color: t.secondary,
                      height: 1.45,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 6),
            Icon(LucideIcons.chevronRight, size: 15, color: t.muted),
          ],
        ),
      ),
    );
  }
}
