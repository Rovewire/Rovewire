import 'dart:convert';

import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/workspace/data.dart';
import '../support/hub.dart';

final hub = Hub();
Json snapshot({
  Json extra = const {},
  List<Json> rows = const [],
  Json operations = const {},
}) => {
  ...hub.snapshots['binding-a']!,
  'features': ['changes.summary', 'changes.diff'],
  'capabilities': {'operations': operations},
  'rows': rows,
  ...extra,
};
Json mount({Json extra = const {}}) => {
  ...objects(hub.catalog['workspaces']).single,
  'label': '航线规划',
  'canBrowseFiles': true,
  ...extra,
};
WorkspaceData projection({
  Json extra = const {},
  Json workspace = const {},
  Json operations = const {},
  List<Json> rows = const [],
  bool online = true,
  Json? tasks,
  Json? status,
  List<Json> inbox = const [],
}) => WorkspaceData.fromSnapshot(
  snapshot(extra: extra, rows: rows, operations: operations),
  mount(extra: workspace),
  online: online,
  status: status ?? hub.status,
  backgroundTasks: tasks,
  inbox: inbox,
);
Json file(String path) => {'path': path, 'kind': 'file'};
Json dir(String path) => {'path': path, 'kind': 'directory'};
Json source(String path, String text) => {
  'kind': 'text',
  'path': path,
  'size': utf8.encode(text).length,
  'content': text,
  'mime': 'text/plain',
};
Json event(String seq) => {
  'kind': 'event',
  'eventKey': 'workspace.changes',
  'value': {'seq': seq},
  'cursor': 'c-$seq',
};
Json result(Json data) => {
  'result': {
    'value': {'availability': 'available', 'lifetime': 'session', 'data': data},
  },
};
Json summary({String rev = 'v1', List<Json>? files}) => result({
  'change_id': 'edit-1',
  'revision': rev,
  'added': 27,
  'deleted': 8,
  'files':
      files ??
      [
        {
          'file_id': 'file-a',
          'path': 'src/position.ts',
          'added': 19,
          'deleted': 5,
        },
        {
          'file_id': 'file-b',
          'path': 'test/position.test.ts',
          'added': 8,
          'deleted': 3,
        },
      ],
});
Json diff({String rev = 'v1', String id = 'file-a'}) => result({
  'change_id': 'edit-1',
  'revision': rev,
  'file_id': id,
  'diff':
      '@@ -15,2 +15,2 @@\n-const start = 0;\n+const start = anchor ?? 0;\n return start;',
});
const markdown = '# 沿海航线\n\n从港口出发，按停靠顺序记录航点。\n\n- 南岸码头\n- 灯塔海湾\n- 北礁观测站';
Future<Json> respond(String op, Json body) async {
  if (op == 'changes') return body['action'] == 'summary' ? summary() : diff();
  return switch (body['action']) {
    'list' when body['path'] == '' => {
      'entries': [
        dir('src'),
        dir('test'),
        file('README.md'),
        file('routes.json'),
      ],
    },
    'list' => {
      'entries': [file('${body['path']}/index.ts')],
    },
    'search' => {
      'entries': [file('src/index.ts')],
    },
    'preview' => source(
      string(body['path']),
      body['path'] == 'README.md' ? markdown : 'const value = 42;',
    ),
    _ => throw StateError('Unexpected action'),
  };
}
