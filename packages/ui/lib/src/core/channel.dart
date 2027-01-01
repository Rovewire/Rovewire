import 'dart:async';
import 'dart:math';

import 'json.dart';

/// A finite set of data operations shared by both renderers. Lifecycle,
/// arbitrary paths and launcher operations have no representation here.
enum Endpoint {
  status('/status'),
  catalog('/api/catalog'),
  usage('/api/usage'),
  subscribe('/api/subscriptions'),
  pairing('/api/pairing'),
  connections('/api/connections'),
  workspaces('/api/workspaces'),
  pickWorkspace('/api/agents'),
  create('/api/sessions/create'),
  bind('/api/sessions/bind'),
  upload('/api/files'),
  saveCopy('/api/save'),
  readResource('/api/exchange'),
  session('/api/sessions');

  const Endpoint(this.path);
  final String path;
}

const _reads = {'snapshot', 'history', 'candidates'};
const _commands = {
  'submit',
  'lookup',
  'cancel',
  'queue',
  'respond',
  'command',
  'fork',
  'models',
  'permissions',
  'modes',
  'changes',
  'pending',
  'release',
  'resume',
  'reasoning',
  'rename',
  'archive',
  'compact',
  'workspace',
};

class ClientRequest {
  ClientRequest(
    this.endpoint, {
    this.key = '',
    this.action = '',
    this.body = const {},
    this.query = const {},
  }) {
    if (endpoint == Endpoint.session &&
        (key.isEmpty ||
            (!_reads.contains(action) && !_commands.contains(action)))) {
      throw const ClientFailure('unsupported_capability');
    }
    if (endpoint == Endpoint.pickWorkspace && key.isEmpty)
      throw const ClientFailure('invalid_request');
    if ((key == '.' || key == '..') || (isRead && body.isNotEmpty))
      throw const ClientFailure('invalid_request');
    if (endpoint == Endpoint.readResource &&
        !const {
          'resource.read',
          'agent.list',
          'job.list',
          'interaction.read',
        }.contains(body['op'])) {
      throw const ClientFailure('unsupported_capability');
    }
  }
  final Endpoint endpoint;
  final String key, action;
  final Json body;
  final Map<String, String> query;
  Duration get timeout => Duration(
    seconds: switch (endpoint) {
      Endpoint.upload => 60,
      Endpoint.pickWorkspace => 300,
      // A native picker, a verified download, a cold launch, and a rollback
      // can all belong to one transaction. The owner bounds each phase.
      // Cancellation and status reads keep their short, independent deadlines.
      Endpoint.connections => switch (body['action']) {
        'connect' || 'enable' || 'offline' || 'rollback' => 600,
        'add' ||
        'workspace' ||
        'sync' ||
        'update' ||
        'disable' ||
        'remove-adapter' => 300,
        'scan' || 'check-updates' => 60,
        _ => 25,
      },
      _ => 25,
    },
  );
  bool get isRead =>
      endpoint == Endpoint.status ||
      endpoint == Endpoint.catalog ||
      endpoint == Endpoint.usage ||
      endpoint == Endpoint.session && _reads.contains(action);
  String get location {
    final base = switch (endpoint) {
      Endpoint.session =>
        '${endpoint.path}/${Uri.encodeComponent(key)}/$action',
      Endpoint.pickWorkspace =>
        '${endpoint.path}/${Uri.encodeComponent(key)}/pick-workspace',
      _ => endpoint.path,
    };
    return query.isEmpty ? base : '$base?${Uri(queryParameters: query).query}';
  }
}

bool _sessionRevision(Json data, {bool hello = false}) {
  final revision = data['revision'];
  if (revision is! int || (revision != 3 && revision != 4)) return false;
  return (hello && !data.containsKey('capability')) ||
      data['capability'] == 'host_session_v1_r$revision';
}

class ClientEvent {
  const ClientEvent(this.type, [this.data = const {}]);
  final String type;
  final Json data;

  // Older streams announce only a client ID and revision. A full status
  // read still validates the capability before any binding may be used.
  static bool acceptsHello(Json data) =>
      string(data['id']).trim().isNotEmpty &&
      (!data.containsKey('method') || data['method'] == 'host_exchange') &&
      _sessionRevision(data, hello: true);
}

abstract interface class WorkbenchChannel {
  /// A fresh stream represents a fresh transport session. The transport owns
  /// credentials and must invalidate late replies before announcing a new hello.
  Stream<ClientEvent> connect();
  Future<Json> request(ClientRequest request);
  Future<void> close();
}

/// The self-hosted service may serve both client builds. Keep the controller
/// scoped to its paired catalog even if the service also has local agents.
/// This is a client policy. The host still validates every session grant.
class ControllerChannel implements WorkbenchChannel {
  const ControllerChannel(this.source);
  final WorkbenchChannel source;

  static bool _remote(Object? key) => key is String && key.startsWith('lan-');

  static Json _remoteView(Json data) {
    final view = {...data}
      ..remove('connections')
      ..remove('importScopes');
    for (final field in ['agents', 'hosts']) {
      if (data[field] is Json) {
        view[field] = <String, dynamic>{
          for (final row in object(data[field]).entries)
            if (_remote(row.key)) row.key: row.value,
        };
      }
    }
    for (final field in ['workspaces', 'sessions']) {
      if (data[field] is List) {
        view[field] = objects(
          data[field],
        ).where((row) => _remote(row['host'])).toList();
      }
    }
    return view;
  }

  @override
  Stream<ClientEvent> connect() => source
      .connect()
      .where((event) => event.type != 'connections.changed')
      .map(
        (event) => event.type == 'status.changed'
            ? ClientEvent(event.type, _remoteView(event.data))
            : event,
      );

  static bool allows(ClientRequest request) => switch (request.endpoint) {
    Endpoint.usage ||
    Endpoint.connections ||
    Endpoint.workspaces ||
    Endpoint.pickWorkspace => false,
    Endpoint.pairing =>
      const {
            'discover',
            'inspect',
            'join',
            'confirm',
            'storage',
            'recent',
            'clear',
            'tasks',
            'switch',
            'merge',
            'registerWorkspace',
            'cancel',
            'direct',
            'retry',
            'disconnect',
            'unpair',
          }.contains(request.body['action']) ||
          request.body['action'] == 'permissions' &&
              request.body['serve'] == false &&
              request.body['mode'] == 'none',
    Endpoint.create || Endpoint.bind => _remote(request.body['host']),
    Endpoint.session => _remote(request.key),
    Endpoint.subscribe => _remote(request.body['binding_id']),
    Endpoint.readResource => _remote(
      object(request.body['target'])['binding_id'],
    ),
    Endpoint.catalog =>
      request.query['device'] != 'local' &&
          (!request.query.containsKey('host') ||
              _remote(request.query['host'])),
    Endpoint.status || Endpoint.upload || Endpoint.saveCopy => true,
  };

  @override
  Future<Json> request(ClientRequest request) async {
    if (!allows(request)) throw const ClientFailure('unsupported_capability');
    final result = await source.request(request);
    return switch (request.endpoint) {
      Endpoint.status || Endpoint.catalog => _remoteView(result),
      _ => result,
    };
  }

  @override
  Future<void> close() => source.close();
}

class ClientFailure implements Exception {
  const ClientFailure(
    this.code, {
    this.unknown = false,
    this.details = const {},
  });
  factory ClientFailure.response(Json data, int status) {
    final body = object(data['body']);
    final code = string(
      body['code'],
      string(data['code'], status == 404 ? 'not_found' : 'http_error'),
    );
    return ClientFailure(
      code,
      unknown:
          data['effect'] == 'unknown' ||
          code == 'outcome_unknown' ||
          (status >= 500 && data['effect'] != 'none'),
      details: data,
    );
  }
  final String code;
  final bool unknown;
  final Json details;
  bool get revoked => const {
    'permission_denied',
    'grant_denied',
    'revoked',
    'stale_binding',
    'unauthorized',
    'session_required',
  }.contains(code);
  String get message => switch (code) {
    'incompatible' => '本机服务版本不兼容，请检查安装版本。',
    'not_connected' || 'session_required' => '尚未连接到服务，请重试。',
    'gateway_unavailable' => '网关暂未就绪。可以先查看设置与诊断。',
    'grant_denied' ||
    'permission_denied' ||
    'revoked' ||
    'unauthorized' => '访问权限已变化，请重新选择工作区。',
    'changed' || 'stale_binding' => '会话连接已变化，请从列表重新选择。',
    'stale_revision' || 'interaction_expired' => '此操作的状态已变化，请刷新后核对。',
    'stale_cursor' => '记录已更新，请重新加载。',
    'external_locked' => '会话正在外部运行，可以先写草稿。',
    'unsupported_capability' || 'unsupported_semantics' => '当前会话不支持此操作。',
    'not_found' => '找不到对应的会话或文件。',
    'workspace_unavailable' => '工作目录不可用，请检查目录和授权。',
    'workspace_unregistered' => '请在所选 Agent 中打开此目录后重试。',
    'cancelled' => '已取消。',
    'backpressure' || 'session_busy' => '当前任务繁忙，请稍后重试。',
    'invalid_request' => '请检查输入后重试。',
    'storage' => '本机保存失败，请检查存储空间和权限。',
    'attachment' => string(details['reason'], '当前会话不支持所选附件。'),
    'timeout' => '服务响应超时，请重试。',
    'invalid_response' => '服务返回的数据不完整，请重新连接。',
    'outcome_unknown' => '操作结果待核对，请勿重复提交。',
    'payload_too_large' => '所选文件或内容过大。',
    _ => unknown ? '操作结果待核对，请勿重复提交。' : '操作未完成，请查看连接状态后重试。',
  };
  @override
  String toString() => message;
}

final _random = Random.secure();
String newRequestId() {
  final bytes = List<int>.generate(16, (_) => _random.nextInt(256));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  final hex = bytes.map((v) => v.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}

class ClientApi {
  ClientApi(this.channel);
  final WorkbenchChannel channel;
  int _epoch = 0;

  int get epoch => _epoch;
  void invalidate() => _epoch++;

  Future<Json> call(ClientRequest request) async {
    final atStart = _epoch;
    try {
      final result = await channel.request(request).timeout(request.timeout);
      if (atStart != _epoch)
        throw ClientFailure('changed', unknown: !request.isRead);
      if (result['status'] == 'error')
        throw ClientFailure.response(result, 400);
      return result;
    } on ClientFailure {
      rethrow;
    } on TimeoutException {
      throw ClientFailure('timeout', unknown: !request.isRead);
    } catch (_) {
      throw ClientFailure('not_connected', unknown: !request.isRead);
    }
  }

  Future<Json> status() async {
    final json = await call(ClientRequest(Endpoint.status));
    // The host session and the client resource envelope negotiate separately.
    if (json['method'] != 'host_exchange' ||
        !_sessionRevision(json) ||
        string(json['instance']).trim().isEmpty) {
      throw const ClientFailure('incompatible');
    }
    return json;
  }

  Future<Json> catalog({
    String host = '',
    String workspace = '',
    String page = '',
    String search = '',
    bool localOnly = false,
  }) => call(
    ClientRequest(
      Endpoint.catalog,
      query: {
        'limit': '50',
        if (host.isNotEmpty) 'host': host,
        if (workspace.isNotEmpty) 'workspace': workspace,
        if (page.isNotEmpty) 'page': page,
        if (search.isNotEmpty) 'q': search,
        if (localOnly) 'device': 'local',
      },
    ),
  );

  Future<Json> read(
    String key,
    String action, [
    Map<String, String> query = const {},
  ]) => call(
    ClientRequest(Endpoint.session, key: key, action: action, query: query),
  );
  Future<Json> action(String key, String action, Json body) => call(
    ClientRequest(Endpoint.session, key: key, action: action, body: body),
  );

  Future<Json> resource(
    String key,
    String sessionId,
    String op,
    Json body,
  ) async {
    final id = newRequestId();
    final result = await call(
      ClientRequest(
        Endpoint.readResource,
        body: {
          'method': 'host_exchange',
          'revision': 3,
          'request_id': id,
          'op': op,
          'target': {'binding_id': key, 'session_id': sessionId},
          'body': body,
        },
      ),
    );
    final envelope = object(result['body']), reply = object(envelope['data']);
    if (envelope['method'] != 'host_exchange' ||
        reply['revision'] != 3 ||
        reply['request_id'] != id ||
        reply['op'] != op)
      throw const ClientFailure('invalid_response');
    if (reply['error'] != null)
      throw ClientFailure.response(object(reply['error']), 400);
    return object(reply['result']);
  }
}
