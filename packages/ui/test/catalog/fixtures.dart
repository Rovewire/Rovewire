import 'package:rovewire_ui/src/core/json.dart';

const Json status = {
  'gateway': {'state': 'ready'},
  'agents': {
    'pi': {'hostRef': 'ref-pi', 'label': 'Pi', 'connected': true},
    'codex': {'hostRef': 'ref-codex', 'label': 'Codex', 'connected': true},
  },
  'connections': <String, dynamic>{},
};

Json directory({
  String host = 'pi',
  String id = 'workspace',
  String path = '/work/航线规划',
  bool create = true,
}) => {
  'host': host,
  'hostRef': 'ref-$host',
  'workspaceId': id,
  'path': path,
  'canRead': true,
  'canContinue': true,
  'canCreate': create,
};

Json session(
  String key, {
  String host = 'pi',
  String id = 'workspace',
  String? title,
  int time = 0,
  bool running = false,
  int pending = 0,
}) => {
  'host': host,
  'hostRef': 'ref-$host',
  'workspaceId': id,
  'nativeHandle': 'handle-$key',
  'boundKey': key,
  'sessionId': 'session-$key',
  'title': title ?? key,
  'lastActivity': time,
  'mode': 'continue',
  'catalogState': running ? 'busy' : 'idle',
  'running': running,
  'pendingCount': pending,
  'awaiting': pending > 0,
};

Json catalog({List<Json>? rows, List<Json>? directories, bool more = false}) =>
    {
      'hosts': {
        'pi': {
          'hostRef': 'ref-pi',
          'state': 'ready',
          'hasMore': more,
          if (more) 'next': 'cursor/π+01',
        },
        'codex': {'hostRef': 'ref-codex', 'state': 'ready'},
      },
      'workspaces':
          directories ??
          [
            directory(),
            directory(host: 'codex', id: 'routes'),
            directory(id: 'maps', path: '/work/离线地图'),
          ],
      'sessions':
          rows ??
          [
            session(
              'route',
              host: 'codex',
              id: 'routes',
              title: '恢复上次阅读的位置',
              time: 30,
            ),
            session(
              'approval',
              title: '检查本地航线文件',
              pending: 2,
              running: true,
              time: 20,
            ),
            session('live', title: '整理沿途停靠点', running: true, time: 10),
            session('maps', id: 'maps', title: '阅读地图', time: 15),
          ],
    };
