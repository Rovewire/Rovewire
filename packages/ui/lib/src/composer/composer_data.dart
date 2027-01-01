import 'dart:convert';

import '../core/json.dart';
import 'attachments.dart';
import 'candidates.dart';
import 'catalog.dart';
import 'interaction.dart';

class QueueEntry {
  QueueEntry.fromJson(Json item, Set<String> actions, bool canGuide)
    : id = string(item['queue_id']),
      text = objects(item['content'])
          .where((p) => p['type'] == 'text')
          .map((p) => string(p['text']))
          .join(' '),
      remove = actions.contains('remove'),
      guide =
          canGuide &&
          actions.contains('steer') &&
          const {'next_turn', 'follow_up'}.contains(item['placement']);
  final String id, text;
  final bool guide, remove;
}

/// Projection of one binding. Never infer a write grant from a displayed value.
class ComposerData {
  ComposerData.fromSnapshot(Json session) {
    final controls = object(session['controls']);
    final caps = object(session['capabilities']);
    final ops = object(caps['operations']);
    final features = strings(session['features']).toSet();
    bool enabled(String name) => switch (object(ops[name])['enabled']) {
      bool flag => flag,
      _ => features.contains(name),
    };
    binding = jsonEncode([
      for (final field in [
        'key',
        'bindingId',
        'hostRef',
        'host',
        'workspaceId',
        'nativeHandle',
        'sessionId',
        'viewId',
        'epoch',
        'mode',
        'deviceId',
        'agentId',
        'shareId',
      ])
        session[field],
    ]);
    readOnly = session['mode'] != 'continue';
    locked = session['occupancy'] == 'external_locked';
    historyPreview = string(session['historyPreview']);
    writable =
        !readOnly &&
        !locked &&
        historyPreview.isEmpty &&
        session['offline'] != true;
    running = session['running'] == true;
    host = string(session['host']);
    attempt = string(
      session['activeAttemptId'],
      string(controls['active_attempt_id']),
    );
    turn = string(controls['turn_id']);
    final hasTurn = attempt.isNotEmpty && turn.isNotEmpty;
    offersCancel =
        writable &&
        running &&
        controls['can_cancel'] == true &&
        enabled('attempt.cancel');
    canCancel = offersCancel && hasTurn;
    canRelease =
        writable &&
        controls['can_release'] == true &&
        enabled('session.release');
    canFork = locked && !readOnly && enabled('session.fork_latest');
    queueRevision = string(session['queueRevision']);
    queueUnknown = session['queueStatus'] == 'unknown';
    final queueKnown =
        queueRevision.isNotEmpty &&
        !queueUnknown &&
        session['queueStatus'] != 'restricted' &&
        session['queueStatus'] != 'inactive';
    final entries = objects(session['queue']);
    queueCount = entries.length;
    expiredCount = objects(session['expiredQueue']).length;
    final actions = writable && queueKnown && enabled('queue.update')
        ? strings(object(ops['queue.update'])['modes']).toSet()
        : <String>{};
    queue = [
      for (final entry in entries)
        if (entry['placement'] != 'next_step')
          QueueEntry.fromJson(
            entry,
            string(entry['queue_id']).isEmpty ? {} : actions,
            running && hasTurn && controls['can_steer'] == true,
          ),
    ];

    final submit = object(ops['message.submit']);
    final modes = strings(session['submitModes'] ?? submit['modes']);
    final lanes = objects(submit['placements']);
    bool available(String mode) {
      if (!writable || !enabled('message.submit') || !modes.contains(mode))
        return false;
      if (submit['modes'] != null && !strings(submit['modes']).contains(mode))
        return false;
      if (!running) {
        if (mode != 'start' ||
            controls['can_submit'] != true ||
            queueUnknown ||
            (queueCount > 0 && !queueKnown))
          return false;
      } else {
        if (mode == 'start' ||
            (mode == 'steer' && (controls['can_steer'] != true || !hasTurn)))
          return false;
      }
      final lane = lanes.where((item) => item['mode'] == mode).firstOrNull;
      if (mode != 'start' && lane == null) return false;
      if (lane?['requires_turn'] == true && !hasTurn) return false;
      if (lane?['requires_queue_revision'] == true && !queueKnown) return false;
      return true;
    }

    final steerFirst = session['runningEnterMode'] == 'steer';
    final primary = !running
        ? ['start']
        : steerFirst
        ? ['steer']
        : ['follow_up', 'queue', 'steer'];
    sendMode = primary.where(available).firstOrNull;
    offeredMode = writable && enabled('message.submit')
        ? primary.where(modes.contains).firstOrNull
        : null;
    final alternate = steerFirst ? 'queue' : 'steer';
    modifiedMode = running || steerFirst
        ? (available(alternate) ? alternate : null)
        : sendMode;
    offeredAlternate =
        running &&
            writable &&
            enabled('message.submit') &&
            modes.contains(alternate) &&
            (alternate != 'steer' || controls['can_steer'] == true)
        ? alternate
        : null;

    policy = AttachmentPolicy.fromSnapshot(
      enabled('message.submit') && (running || modes.contains('start'))
          ? object(session['attachmentPolicy'])
          : const {},
      session['imageInputDisabled'] == true,
    );
    final source = object(ops['input.candidates']);
    final kinds = strings(
      source['kinds'] ??
          caps['candidateKinds'] ??
          [
            if (caps['files'] == true) 'file',
            if (caps['commands'] == true) 'command',
          ],
    );
    candidateKinds = {
      if (writable && enabled('input.candidates')) ...[
        if (kinds.contains('file') && caps['files'] != false)
          CandidateKind.file,
        if (kinds.contains('session')) CandidateKind.session,
        if (kinds.contains('command') &&
            caps['commands'] != false &&
            enabled('command.invoke'))
          CandidateKind.command,
      ],
    };
    hint = locked
        ? '外部占用中，可先写草稿'
        : session['occupancy'] == 'external_unknown'
        ? '发送消息继续对话'
        : [
            '输入消息',
            if (candidateKinds.contains(CandidateKind.file))
              '@ 引用文件'
            else if (candidateKinds.contains(CandidateKind.session))
              '@ 引用会话',
            if (hasCommand) '/ 查看命令',
          ].join('，');

    settings = SessionSettings(
      session,
      enabled,
      editable: writable && !running,
    );
    final summary = object(session['summary']);
    final pending = objects(session['pending']);
    final kindsPending = strings(summary['kinds'] ?? session['pendingKinds']);
    claimable = summary['claimable'] == true;
    pendingCount = integer(
      summary['count'],
      pending.isNotEmpty
          ? pending.length
          : (kindsPending.isNotEmpty ||
                    claimable ||
                    summary['blocking'] == true ||
                    summary['unclaimed'] == true
                ? 1
                : 0),
    );
    canReadPending =
        writable &&
        pendingCount > 0 &&
        enabled('interaction.read') &&
        (enabled('interaction.claim') ||
            (!claimable && controls['can_respond'] == true));
    final canRespond =
        writable &&
        !claimable &&
        controls['can_respond'] == true &&
        enabled('interaction.respond');
    final open = <String, Json>{};
    final ambiguous = <String>{};
    for (final item in pending) {
      if (item['state'] != 'open') continue;
      final id = string(item['interaction_id']);
      if (open.containsKey(id)) ambiguous.add(id);
      open[id] = item;
    }
    requests = [
      if (pendingCount > 0 && !readOnly)
        for (final item in open.values)
          InteractionRequest.fromJson(
            item,
            canRespond:
                canRespond && !ambiguous.contains(item['interaction_id']),
            turn: turn,
            attempt: attempt,
            permission: settings.preset,
          ),
    ];
    needsPending =
        pendingCount > 0 &&
        (claimable ||
            requests.length < pendingCount ||
            kindsPending.any((kind) => !requests.any((r) => r.kind == kind)));
    inputScope = jsonEncode([
      settings.revision,
      turn,
      attempt,
      running,
      queueRevision,
      queueCount,
      queueUnknown,
      sendMode,
      modifiedMode,
      candidateKinds.map((v) => v.name).toList(),
    ]);
  }

  late final String binding,
      historyPreview,
      host,
      attempt,
      turn,
      queueRevision,
      hint,
      inputScope;
  late final bool readOnly,
      writable,
      locked,
      running,
      offersCancel,
      canCancel,
      canRelease,
      canFork;
  late final bool queueUnknown, claimable, canReadPending, needsPending;
  late final int queueCount, expiredCount, pendingCount;
  late final String? sendMode, modifiedMode, offeredMode, offeredAlternate;
  late final Set<CandidateKind> candidateKinds;
  late final AttachmentPolicy policy;
  late final SessionSettings settings;
  late final List<QueueEntry> queue;
  late final List<InteractionRequest> requests;

  bool get hasCommand => candidateKinds.contains(CandidateKind.command);
  bool get canSwitchModel => settings.canSetModel;

  Json submit(String text, String mode, List<String> files) => {
    'mode': mode,
    'text': text,
    'files': files,
    if (attempt.isNotEmpty) 'attemptId': attempt,
    if (queueRevision.isNotEmpty) 'acknowledgedQueueRevision': queueRevision,
  };
}

String sendLabel(String mode) => switch (mode) {
  'queue' => '排到下一轮',
  'follow_up' => '发送后续消息',
  'steer' => '引导插话',
  _ => '发送',
};
