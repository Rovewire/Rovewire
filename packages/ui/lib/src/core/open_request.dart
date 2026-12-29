import 'dart:async';

import 'channel.dart';
import 'directory.dart';
import 'identity.dart';
import 'json.dart';

/// A failed first read does not mean the service failed to create its binding.
/// Save the request identity only. Recovery reads are safe to run immediately.
/// A second admission attempt requires another user action for the same target.
class OpenRequests {
  OpenRequests(this.directory, {this.onProgress});
  final void Function(String cursor)? onProgress;

  // Only a verified, advancing journal cursor may extend an opening read.
  // Each slice is a GET on the original binding. Never replay admission.
  Future<Json> snapshot(
    String key,
    bool Function() allowed, {
    bool opening = true,
    String rowsTag = '',
  }) async {
    var last = BigInt.zero;
    while (allowed()) {
      try {
        return await directory.api.read(key, 'snapshot', {
          if (rowsTag.isNotEmpty) 'rowsTag': rowsTag,
        });
      } on ClientFailure catch (error) {
        final cursor = string(error.details['historyProgress']);
        if (!allowed() ||
            error.code != 'backpressure' ||
            error.unknown ||
            !RegExp(r'^[1-9]\d{0,18}$').hasMatch(cursor))
          rethrow;
        final pos = BigInt.parse(cursor);
        if (pos <= last) rethrow;
        last = pos;
        if (opening) onProgress?.call(cursor);
      }
    }
    throw const ClientFailure('changed');
  }

  final DirectoryController directory;
  final _unresolved = <String, String>{};
  final _reading = <String, Future<Json>>{};

  Future<Json> send({
    required SessionTarget target,
    required String operation,
    required String mode,
    required bool Function() current,
    required Future<Json> Function(String requestId) admit,
    bool automatic = false,
  }) {
    final instance = directory.instance;
    final scope = target.localKey(directory.status);
    final key = identity([
      instance,
      target.hostRef,
      scope,
      operation,
      mode,
      if (operation == 'fork') ...[target.key, target.sessionId],
    ]);
    final streamKey = identity([key, '${directory.api.epoch}']);
    final active = _reading[streamKey];
    if (active != null) return active;
    final prior = _unresolved[key];
    if (prior == null && _unresolved.length >= 32)
      throw const ClientFailure('backpressure');
    if (automatic && prior != null)
      throw const ClientFailure('outcome_unknown', unknown: true);
    final id = prior ?? newRequestId();

    bool allowed() =>
        current() &&
        directory.online &&
        directory.instance == instance &&
        target.trustedBy(directory.status) &&
        target.localKey(directory.status) == scope;

    Future<Json> open() async {
      try {
        final result = await admit(id);
        _unresolved.remove(key);
        return result;
      } on ClientFailure catch (error) {
        if (!error.unknown) {
          if (error.revoked) _unresolved.remove(key);
          rethrow;
        }
        if (error.details['requestId'] != null &&
            error.details['requestId'] != id)
          rethrow;
        _unresolved[key] = id;
        if (!allowed()) rethrow;
        try {
          final result = await _recover(
            target,
            operation,
            mode,
            id,
            error.details,
            allowed,
          );
          if (result != null && allowed()) {
            _unresolved.remove(key);
            return result;
          }
        } on ClientFailure catch (read) {
          if (read.revoked || read.code == 'changed') {
            _unresolved.remove(key);
            rethrow;
          }
        }
        // A catalog refresh can surface the accepted binding even when the
        // first history read has not finished. Never repeat a POST here.
        if (allowed()) unawaited(directory.refresh());
        rethrow;
      }
    }

    final work = open().whenComplete(() {
      _reading.remove(streamKey);
    });
    _reading[streamKey] = work;
    return work;
  }

  Future<Json?> _recover(
    SessionTarget target,
    String op,
    String mode,
    String id,
    Json error,
    bool Function() allowed,
  ) async {
    final confirmed = object(error['confirmed']);
    final receipt = object(confirmed['receipt']);
    final acknowledged =
        error['stage'] == 'refresh' &&
        error['requestId'] == id &&
        receipt['receipt_id'] == id &&
        (receipt['state'] == 'completed' && receipt['effect'] == 'applied' ||
            receipt['state'] == 'accepted' && receipt['effect'] == 'admitted');
    if (!acknowledged && (op != 'bind' || confirmed.isNotEmpty)) return null;
    final catalog = await directory.api.catalog(
      host: target.host,
      workspace: target.workspaceId,
    );
    if (!allowed()) return null;
    final host = object(object(catalog['hosts'])[target.host]);
    if (host['state'] != 'ready' || host['hostRef'] != target.hostRef)
      return null;
    final space = objects(catalog['workspaces']).where(target.sameSpace);
    if (space.length != 1 ||
        space.single['canRead'] != true ||
        mode != 'read' && space.single['canContinue'] != true)
      return null;
    final rows = objects(catalog['sessions']).where(
      (row) =>
          target.sameSpace(row) &&
          (mode == 'read') == (row['mode'] == 'read') &&
          (op != 'bind' || target.matches(row)) &&
          (!acknowledged ||
              (row['boundKey'] == confirmed['bindingId'] &&
                  row['sessionId'] == confirmed['sessionId'])),
    );
    if (rows.length != 1) return null;
    final found = SessionTarget(rows.single);
    if (found.key.isEmpty || found.sessionId.isEmpty) return null;
    final result = await this.snapshot(found.key, allowed);
    final snapshot = object(result['session']);
    if (!allowed() ||
        !found.sameBinding(snapshot) ||
        (snapshot['mode'] == 'read') != (mode == 'read'))
      return null;
    return result;
  }
}
