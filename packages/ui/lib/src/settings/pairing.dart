import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/foundation.dart' show setEquals;

import '../core/json.dart';
import '../design/components.dart';
import 'actions.dart';
import 'controls.dart';
import 'pairing_controls.dart';
import 'network_controls.dart';
import 'pairing_data.dart';
import 'settings_data.dart';

class PairingPane extends StatefulWidget {
  const PairingPane({
    super.key,
    required this.data,
    required this.page,
    required this.anchor,
    required this.onAction,
    this.now,
  });
  final SettingsData data;
  final SettingsPageInfo page;
  final Widget Function(SettingSpec, Widget) anchor;
  final SettingsAction onAction;
  final DateTime Function()? now;
  @override
  State<PairingPane> createState() => _PairingPaneState();
}

class _PairingPaneState extends State<PairingPane> with WidgetsBindingObserver {
  // A client may reopen settings without restarting its service subscription.
  // Reuse neither an old flow number nor an outstanding inspection ticket.
  static int _sequence = 0;
  int? _flow;
  int _ticket = 0, _expires = 0;
  String _intent = '', _notice = '', _progress = '', _request = '';
  bool _hidden = false, _syncing = false;
  Timer? _poll, _tick;
  PairingReply? _reply;
  Device? _joining, _editing;
  List<Share>? _options;
  final _selected = <String>{};
  final _prompt = SettingsPrompt();
  LanData get lan => widget.data.lan!;
  PairedDevice? get peer => lan.peer;
  bool get blocked => !widget.data.online || _hidden;
  int get now => (widget.now?.call() ?? DateTime.now()).millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _schedule();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _reset();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.inactive) return;
    final hidden = state != AppLifecycleState.resumed;
    if (hidden == _hidden) return;
    setState(() {
      _hidden = hidden;
      if (hidden) {
        _reset();
      } else {
        _schedule();
      }
    });
  }

  @override
  void didUpdateWidget(PairingPane old) {
    super.didUpdateWidget(old);
    final previous = old.data.lan!, before = previous.peer;
    final identity =
        old.data.instance != widget.data.instance ||
        previous.local.id != lan.local.id ||
        previous.peers.length != lan.peers.length ||
        previous.networks.firstOrNull?['id'] !=
            lan.networks.firstOrNull?['id'] ||
        before?.id != peer?.id ||
        before?.role != peer?.role ||
        old.data.online != widget.data.online;
    final changed =
        before?.revision != peer?.revision ||
        !setEquals(
          before?.shares.map((s) => (s.id, s.name)).toSet(),
          peer?.shares.map((s) => (s.id, s.name)).toSet(),
        );
    if (identity || changed) {
      final editing = _options != null || _request == 'inspect';
      _reset(cancel: lan.multi || peer == null);
      if (!identity && editing) _notice = '授权已变更，请重新打开「调整授权」。';
    }
    if (previous.error != lan.error) _notice = '';
    _schedule();
  }

  void _reset({bool cancel = true}) {
    final flow = _flow;
    _ticket++;
    _poll?.cancel();
    _tick?.cancel();
    _prompt.dismiss();
    _flow = null;
    _reply = null;
    _options = null;
    _editing = null;
    _joining = null;
    _selected.clear();
    _expires = 0;
    _syncing = false;
    _intent = _notice = _progress = _request = '';
    if (cancel && flow != null) unawaited(_cancel(flow, _ticket));
  }

  Future<void> _cancel(int flow, int ticket) async {
    try {
      await invoke(widget.onAction, 'pairing', {
        'action': 'cancel',
        'flow': flow,
      });
    } catch (_) {
      if (mounted && ticket == _ticket && !blocked && _notice.isEmpty) {
        setState(() => _notice = '未能确认配对已停止，请检查本机服务。');
      }
    }
  }

  void _start(String action) {
    if (blocked || (peer != null && !lan.multi) || _syncing) return;
    if (_flow != null) {
      setState(_reset);
      return;
    }
    setState(() {
      _flow = ++_sequence;
      _intent = action;
      _notice = '';
      _progress = action == 'invite' ? '正在生成配对信息…' : '正在查找局域网内的电脑…';
    });
    _send(action);
  }

  void _schedule() {
    _tick?.cancel();
    if (blocked) return;
    final deadline = _expires <= 0 && peer?.state == 'retrying'
        ? peer!.nextRetryAt
        : _expires;
    final remaining = deadline - now;
    if (remaining <= 0) {
      if (_expires > 0) {
        _reply = null;
        _expires = 0;
        _selected.clear();
        _progress = '正在更新配对信息…';
      }
      return;
    }
    _tick = Timer(Duration(milliseconds: (remaining - 1) % 1000 + 1), () {
      if (mounted) setState(_schedule);
    });
  }

  void _fail(String code) {
    _reset();
    _notice = problem(code);
  }

  Future<void> _send(String action, [Json args = const {}]) async {
    if (_flow == null || blocked) return;
    _poll?.cancel();
    final ticket = ++_ticket;
    try {
      final result = PairingReply(
        await invoke(widget.onAction, 'pairing', {
          'action': action,
          'flow': _flow,
          ...args,
        }),
      );
      if (!mounted || ticket != _ticket || blocked) return;
      setState(() {
        if (result.local.id != lan.local.id) return _fail('invalid_identity');
        if (result.peer != null &&
            (!result.multi ||
                action == 'accept' ||
                result.peers.length != lan.peers.length ||
                result.networks.firstOrNull?['id'] !=
                    lan.networks.firstOrNull?['id'])) {
          _reset(cancel: false);
          _syncing = true;
          _progress = '配对已完成，正在同步连接状态…';
          return;
        }
        if (_intent == 'invite') {
          _invitation(result);
        } else {
          _discovery(result);
        }
      });
      if (ticket == _ticket)
        _poll = Timer(const Duration(seconds: 1), () => _send('inspect'));
    } catch (e) {
      if (!mounted || ticket != _ticket) return;
      final code = errorCode(e);
      if ((action == 'accept' || action == 'deny') &&
          code == 'stale_revision') {
        setState(() => _notice = '配对请求已变更，请重新核对。');
        _send('inspect');
      } else {
        setState(() => _fail(code));
      }
    }
  }

  void _invitation(PairingReply result) {
    final expires = result.expiresAt > 0
        ? result.expiresAt
        : result.pending != null
        ? _expires
        : 0;
    if (expires <= now) {
      _expires = 0;
      _reply = null;
      _selected.clear();
      _tick?.cancel();
      _progress = '正在更新配对信息…';
      return;
    }
    if (result.pending != null) {
      if (result.pending!.id.isEmpty || result.approvalId.isEmpty)
        return _fail('invite_closed');
      final previous = _reply;
      if (expires != _expires ||
          previous?.approvalId != result.approvalId ||
          previous?.pending?.identity != result.pending!.identity) {
        _selected.clear();
      } else {
        final old = {
          for (final s in previous!.workspaces ?? const <Share>[]) s.id: s.name,
        };
        final retained = (result.workspaces ?? const <Share>[])
            .where((s) => old[s.id] == s.name)
            .map((s) => s.id)
            .toSet();
        _selected.retainAll(retained);
      }
      _progress = '收到配对请求，请核对对方的电脑名称和设备标识。';
    } else {
      if (result.qr.isEmpty || !validCode(result.code))
        return _fail('invite_closed');
      _selected.clear();
      _progress = '';
    }
    _expires = expires;
    _reply = result;
    _schedule();
  }

  void _discovery(PairingReply result) {
    if (result.error.isNotEmpty) return _fail(result.error);
    _reply = result;
    if (_joining != null) {
      if (result.joining.isNotEmpty && result.joining != _joining!.id)
        return _fail('invalid_identity');
      if (result.review['networkId'] != null) {
        _progress = '请核对新连接的设备与网络。';
        return;
      }
      _progress = '已发送配对请求，正在等待 ${_joining!.name} 确认。';
      return;
    }
    if (_editing != null &&
        !result.discovered.any((d) => d.identity == _editing!.identity)) {
      _prompt.dismiss();
      _editing = null;
      _notice = problem('peer_unavailable');
    }
    _progress = result.discovered.isEmpty
        ? '正在查找电脑…请在对方电脑上打开「显示配对信息」。'
        : '已发现 ${result.discovered.length} 台电脑';
  }

  Future<void> _join(Device device) async {
    if (_prompt.open || blocked || _intent != 'discover' || _joining != null)
      return;
    final flow = _flow;
    _editing = device;
    setState(() => _notice = '');
    final code = await _prompt.show<String>(
      context,
      '输入配对码',
      (_) => CodePrompt(device),
    );
    if (!mounted || _flow != flow || _editing != device || blocked) return;
    _editing = null;
    if (code == null ||
        !validCode(code) ||
        _reply?.discovered.any((d) => d.identity == device.identity) != true)
      return;
    setState(() {
      _joining = device;
      _reply = null;
      _progress = '正在连接 ${device.name}…';
    });
    await _send('join', {
      'id': device.id,
      'code': code,
      if (lan.multi) 'review': true,
    });
  }

  void _respond(PairingReply reply, bool accept, [Json? permissions]) {
    if (_reply != reply || reply.pending == null || blocked || _expires <= now)
      return;
    final ids = _selected.toList();
    setState(() {
      _tick?.cancel();
      _reply = null;
      _expires = 0;
      _selected.clear();
      _notice = '';
      _progress = accept ? '正在确认配对…' : '正在拒绝请求…';
    });
    _send(accept ? 'accept' : 'deny', {
      'id': reply.pending!.id,
      'approvalId': reply.approvalId,
      if (accept) 'workspaces': ids,
      if (permissions != null) 'permissions': permissions,
      if (accept && reply.merge.isNotEmpty) 'merge': reply.merge,
    });
  }

  Future<void> _manage(String action) async {
    final target = peer;
    if (blocked ||
        target == null ||
        _request.isNotEmpty ||
        _prompt.open ||
        target.revision.isEmpty)
      return;
    if (action == 'unpair') {
      final confirmed = await _prompt.confirm(
        context,
        title: '解除配对',
        detail: '${target.name} · ${target.detail}',
        message: '将断开连接并移除配对记录。再次连接需要重新配对。',
        action: '确认解除配对',
      );
      if (!mounted ||
          !confirmed ||
          blocked ||
          peer?.id != target.id ||
          peer?.revision != target.revision)
        return;
    }
    if ((action == 'inspect' || action == 'grants') && !target.host) return;
    final ticket = ++_ticket;
    setState(() {
      _notice = '';
      _request = action;
    });
    try {
      final reply = PairingReply(
        await invoke(widget.onAction, 'pairing', {
          'action': action,
          if (action != 'inspect') 'revision': target.revision,
          if (action == 'grants') 'workspaces': _selected.toList(),
        }),
      );
      if (!mounted || ticket != _ticket) return;
      if (action == 'inspect') {
        final other = reply.peer;
        if (reply.local.id != lan.local.id ||
            other == null ||
            !other.host ||
            other.id != target.id ||
            other.revision != target.revision ||
            reply.workspaces == null ||
            !setEquals(
              other.shares.map((s) => s.id).toSet(),
              target.shares.map((s) => s.id).toSet(),
            )) {
          _notice = '工作区已变更，请重新选择。';
          return;
        }
        _options = reply.workspaces;
        _selected
          ..clear()
          ..addAll(other.shares.map((s) => s.id));
        _selected.retainAll(_options!.map((s) => s.id).toSet());
      } else {
        _options = null;
        _selected.clear();
      }
    } catch (e) {
      if (!mounted || ticket != _ticket) return;
      _notice = problem(e);
      if (errorCode(e) == 'stale_revision') {
        _options = null;
        _selected.clear();
      }
    } finally {
      if (mounted && ticket == _ticket) setState(() => _request = '');
    }
  }

  void _toggle(String id) {
    if (blocked || _request.isNotEmpty) return;
    setState(() {
      if (!_selected.remove(id)) _selected.add(id);
    });
  }

  Widget _credentials(PairingReply reply) {
    final seconds = math.max(0, ((_expires - now) / 1000).ceil());
    final time =
        '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';
    final pending = reply.pending;
    if (pending != null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingRow(pending.name, pending.detail, Detail('请在 $time 内确认')),
          if (reply.multi) ...[
            Detail(
              '新成员可访问本网络已共享项目的已有和后续对话，也能移除其他成员。${lan.networks.isEmpty ? '' : networkLabel(lan.networks.first)}',
            ),
            if (reply.merge.isNotEmpty) const Detail(mergeWarning, error: true),
            PermissionEditor(
              key: ValueKey(reply.approvalId),
              initial: lan.permissions,
              choices: reply.workspaces ?? const [],
              canHost: widget.data.management != null,
              label: reply.merge.isEmpty ? '确认配对' : '确认配对并整合',
              onSave: (value, _) => _respond(reply, true, value),
            ),
          ] else
            GrantPicker(reply.workspaces ?? const [], _selected, _toggle),
          Wrap(
            spacing: 8,
            runSpacing: 6,
            alignment: WrapAlignment.end,
            children: [
              RwButton(label: '拒绝', onPressed: () => _respond(reply, false)),
              if (!reply.multi)
                RwButton(
                  label: '确认配对',
                  primary: true,
                  onPressed: () => _respond(reply, true),
                ),
            ],
          ),
        ],
      );
    }
    final t = context.rw;
    final copy = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text('一次性配对码'),
        const SizedBox(height: 6),
        SelectableText(
          groupedCode(reply.code),
          textDirection: TextDirection.ltr,
          style: TextStyle(
            fontFamily: t.mono,
            fontSize: t.uiSize + 5,
            fontWeight: FontWeight.w500,
            color: t.text,
          ),
        ),
        const SizedBox(height: 6),
        const Detail('字母区分大小写。配对码和二维码每 3 分钟同时更新。'),
        Detail('$time 后自动更新'),
      ],
    );
    return LayoutBuilder(
      builder: (context, b) {
        final qr = Semantics(
          image: true,
          label: '本机配对二维码',
          child: SizedBox.square(
            dimension: math.min(184, b.maxWidth),
            child: CustomPaint(painter: PairingMatrix(reply.qr)),
          ),
        );
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 12),
          child: b.maxWidth < 500
              ? Column(children: [copy, const SizedBox(height: 12), qr])
              : Row(
                  children: [
                    Expanded(child: copy),
                    qr,
                  ],
                ),
        );
      },
    );
  }

  List<Widget> _setup(List<SettingSpec> rows) {
    final discover = rows.firstWhere((row) => row.id == 'discover');
    final invite = rows.where((row) => row.id == 'invite').firstOrNull;
    final finding = _intent == 'discover', showing = _intent == 'invite';
    final disabled = blocked || _syncing;
    return [
      widget.anchor(
        discover,
        SettingRow(
          discover.label,
          discover.note,
          RwButton(
            label: _joining != null
                ? '取消连接'
                : finding
                ? '停止查找'
                : '连接其他电脑',
            onPressed: disabled || showing ? null : () => _start('discover'),
          ),
        ),
      ),
      if ((finding || _syncing) && _progress.isNotEmpty)
        Detail(_progress, live: true),
      if (finding &&
          _joining != null &&
          _reply?.review['networkId'] != null) ...[
        SettingRow(_joining!.name, _joining!.detail, null),
        Detail(
          '加入 ${networkLabel({'name': _reply!.review['nameOfNetwork'], 'id': _reply!.review['networkId']})}。当前网络内的所有成员都能访问你选择共享的内容。',
        ),
        PermissionEditor(
          key: ValueKey(_reply!.review['networkId']),
          initial: const {},
          choices: _reply!.workspaces ?? const [],
          canHost: widget.data.management != null,
          allowMerge: lan.networks.isNotEmpty,
          label: '确认加入',
          onSave: (value, merge) {
            final review = _reply!.review;
            setState(() => _reply = null);
            _send('confirm', {
              'id': review['id'],
              'networkId': review['networkId'],
              'permissions': value,
              'merge': merge,
            });
          },
        ),
      ],
      if (finding && _joining == null)
        for (final d in _reply?.discovered ?? const <Device>[])
          SettingRow(
            d.name,
            d.detail,
            Semantics(
              label: '连接 ${d.name} · ${d.detail}',
              child: RwButton(label: '连接', onPressed: () => _join(d)),
            ),
            key: ValueKey(d.id),
          ),
      if (invite != null)
        widget.anchor(
          invite,
          SettingRow(
            invite.label,
            invite.note,
            RwButton(
              label: showing ? '隐藏配对信息' : '显示配对信息',
              onPressed: disabled || finding ? null : () => _start('invite'),
            ),
          ),
        ),
      if (showing && _progress.isNotEmpty) Detail(_progress, live: true),
      if (showing && _reply != null && _expires > now) _credentials(_reply!),
    ];
  }

  List<Widget> _paired(List<SettingSpec> rows, PairedDevice p) {
    final locked =
        blocked || _request.isNotEmpty || p.revision.isEmpty || p.id.isEmpty;
    final busy = locked || _options != null;
    final remaining = ((p.nextRetryAt - now) / 1000).ceil();
    final unchanged = setEquals(p.shares.map((s) => s.id).toSet(), _selected);
    return [
      widget.anchor(
        rows[0],
        SettingRow(
          p.name,
          '${p.detail} · 本机是${p.host ? '被控端' : '控制端'}',
          RwButton(
            label: p.canDisconnect
                ? '断开'
                : p.state == 'paused'
                ? '连接'
                : '重试',
            onPressed: busy
                ? null
                : () => _manage(p.canDisconnect ? 'disconnect' : 'retry'),
          ),
          extra: StatusLabel(
            blocked ? '正在重新连接本机服务' : p.status(remaining),
            good: !blocked && p.state == 'connected',
          ),
        ),
      ),
      widget.anchor(
        rows[1],
        SettingRow(
          rows[1].label,
          rows[1].note,
          p.host && widget.data.management != null
              ? RwButton(
                  label: _options != null
                      ? '取消调整'
                      : _request == 'inspect'
                      ? '正在读取…'
                      : '调整授权',
                  onPressed: locked
                      ? null
                      : () {
                          if (_options == null) {
                            _manage('inspect');
                          } else {
                            setState(() {
                              _options = null;
                              _selected.clear();
                            });
                          }
                        },
                )
              : null,
        ),
      ),
      if (_options != null) ...[
        GrantPicker(_options!, _selected, _toggle),
        Align(
          alignment: Alignment.centerRight,
          child: RwButton(
            label: '保存授权',
            primary: true,
            onPressed: locked || unchanged ? null : () => _manage('grants'),
          ),
        ),
      ],
      widget.anchor(
        rows[2],
        SettingRow(
          rows[2].label,
          p.description,
          RwButton(
            label: '解除配对',
            danger: true,
            onPressed: busy ? null : () => _manage('unpair'),
          ),
        ),
      ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final group = widget.page.groups.entries.first;
    final message = blocked
        ? '本机服务连接已断开，恢复后可继续操作。'
        : _notice.isNotEmpty
        ? _notice
        : lan.error.isEmpty
        ? ''
        : problem(lan.error);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Tooltip(
          message: lan.local.id,
          child: Text(
            '本机 · ${lan.local.name} · ${lan.local.detail}',
            style: TextStyle(color: context.rw.secondary),
          ),
        ),
        if (message.isNotEmpty) Detail(message, error: true, live: true),
        if (lan.multi && lan.networks.isNotEmpty)
          NetworkControls(
            key: ValueKey(lan.revision),
            data: widget.data,
            onAction: widget.onAction,
            disabled: blocked || _flow != null,
          ),
        Section(
          group.key,
          peer == null || lan.multi
              ? _setup(group.value)
              : _paired(group.value, peer!),
        ),
      ],
    );
  }
}
