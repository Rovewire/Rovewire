import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

typedef Fields = Map<Object?, Object?>;
typedef CloseRequest = ({int id, String source});
typedef BarLayout = ({
  int geometry,
  double height,
  Rect? drag,
  bool dark,
  int background,
});

Fields _fields(Object? input) {
  if (input is! Fields) throw const WindowFailure('invalid_response');
  return input;
}

double _measure(Object? value) =>
    value is num && value.isFinite ? value.toDouble() : 0;
CloseRequest _close(Object? value) {
  final fields = _fields(value);
  final id = integer(fields['id']);
  final source = string(fields['source']);
  if (id <= 0 ||
      !const {'window', 'settingsExit', 'trayExit'}.contains(source)) {
    throw const WindowFailure('invalid_response');
  }
  return (id: id, source: source);
}

class WindowFailure implements Exception {
  const WindowFailure(this.code);
  final String code;
}

class WindowSnapshot {
  WindowSnapshot(Fields data)
    : epoch = integer(data['epoch']),
      seq = integer(data['seq']),
      presentation = string(data['presentation']),
      phase = string(data['phase']),
      locked = data['locked'] == true,
      maximized = data['maximized'] == true,
      tray = string(data['tray']),
      capabilities = strings(data['capabilities']).toSet(),
      pending = data['pending'] == null ? null : _close(data['pending']) {
    if (data['v'] != 1 ||
        epoch <= 0 ||
        seq <= 0 ||
        !const {'visible', 'minimized', 'hidden'}.contains(presentation) ||
        !const {
          'starting',
          'ready',
          'deciding',
          'stopping',
          'recovering',
        }.contains(phase)) {
      throw const WindowFailure('version_mismatch');
    }
    final frame = _fields(data['frame']);
    geometry = integer(frame['geometry']);
    overlay = frame['mode'] == 'overlay';
    final rect = frame['safe'];
    safe =
        rect is Fields &&
            capabilities.contains('overlay') &&
            frame['highContrast'] != true
        ? (
            left: _measure(rect['left']),
            right: _measure(rect['right']),
            top: _measure(rect['top']),
            height: _measure(rect['minHeight']),
          )
        : null;
  }

  final int epoch, seq;
  final String presentation, phase, tray;
  final bool locked, maximized;
  final Set<String> capabilities;
  final CloseRequest? pending;
  late final int geometry;
  late final bool overlay;
  late final ({double left, double top, double right, double height})? safe;
  bool get visible => presentation == 'visible' && !locked;
}

sealed class WindowEvent {
  const WindowEvent();
}

class SettingsRequested extends WindowEvent {
  const SettingsRequested();
}

class SessionEnding extends WindowEvent {
  const SessionEnding(this.phase);
  final String phase;
}

class ExitResult extends WindowEvent {
  const ExitResult(this.id, this.status);
  final int id;
  final String status;
}

class Closing extends WindowEvent {
  const Closing(this.request);
  final CloseRequest request;
}

/// Window events are local to this engine. Business channels and model
/// outputs cannot produce a close, system picker or external link command.
class WindowChannel extends ValueNotifier<WindowSnapshot?> {
  WindowChannel({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel('rovewire/window.v1'),
      super(null);
  final MethodChannel _channel;
  final caption = ValueNotifier((hover: '', pressed: ''));
  final _events = StreamController<WindowEvent>.broadcast();
  Stream<WindowEvent> get events => _events.stream;
  int _layout = 0, _pick = 0;
  bool _closed = false;
  final _early = <MethodCall>[];

  Future<Object?> _invoke(
    String method, [
    Fields extra = const {},
    Duration? timeout = const Duration(seconds: 4),
  ]) async {
    if (_closed) throw const WindowFailure('host_unavailable');
    try {
      final request = _channel.invokeMethod<Object?>(method, {
        if (method != 'attach') 'epoch': value!.epoch,
        ...extra,
      });
      return await (timeout == null ? request : request.timeout(timeout));
    } on PlatformException catch (e) {
      throw WindowFailure(e.code);
    } on MissingPluginException {
      throw const WindowFailure('host_unavailable');
    } on TimeoutException {
      throw const WindowFailure('timeout');
    }
  }

  void _apply(Object? data) {
    if (_closed) return;
    final state = WindowSnapshot(_fields(data));
    final prev = value;
    if (prev != null && (prev.epoch != state.epoch || state.seq <= prev.seq))
      return;
    value = state;
    if (state.pending != null &&
        state.phase == 'deciding' &&
        state.pending != prev?.pending) {
      _events.add(Closing(state.pending!));
    }
  }

  Future<void> _handle(MethodCall call) async {
    if (_closed) return;
    if (value == null) {
      if (_early.length < 32) _early.add(call);
      return;
    }
    final args = _fields(call.arguments);
    if (args['epoch'] != value!.epoch) return;
    switch (call.method) {
      case 'stateChanged':
        _apply(args['state']);
      case 'captionChanged':
        caption.value = (
          hover: string(args['hover']),
          pressed: string(args['pressed']),
        );
      case 'openSettings':
        _events.add(const SettingsRequested());
      case 'closeRequested':
        _events.add(Closing(_close(args['request'])));
      case 'sessionEnding':
        _events.add(SessionEnding(string(args['phase'])));
      case 'exitResult':
        _events.add(ExitResult(integer(args['id']), string(args['status'])));
      default:
        throw MissingPluginException();
    }
  }

  Future<void> attach() async {
    _channel.setMethodCallHandler(_handle);
    _apply(await _invoke('attach', {'v': 1}));
    for (final event in _early) {
      await _handle(event);
    }
    _early.clear();
  }

  Future<void> refresh() async => _apply(await _invoke('getState'));
  Future<void> show() async => _apply(await _invoke('show'));
  Future<void> notifyCompletion(Object? preference) async {
    final state = value;
    if (_closed ||
        state == null ||
        !state.capabilities.contains('completionNotification') ||
        state.phase == 'stopping' ||
        preference == 'never')
      return;
    try {
      // The host samples foreground ownership when the shell receives the
      // request, so a stale visibility event cannot change the decision.
      await _invoke('notifyCompletion', {
        'mode': preference == 'always' ? 'always' : 'unfocused',
      });
    } on WindowFailure {
      // Shell availability must never change the result of an agent turn.
    }
  }

  Future<void> requestExit() async {
    final request = _close(await _invoke('requestExit'));
    if (!_closed) _events.add(Closing(request));
  }

  // Keyboard and assistive technology use the same native dispatch as a pointer.
  Future<void> captionAction(String action) async {
    try {
      await _invoke('captionAction', {'action': action});
    } on WindowFailure {
      if (!_closed) await refresh().catchError((Object _) {});
    }
  }

  Future<void> setBar(BarLayout layout) async {
    final rect = layout.drag;
    _apply(
      await _invoke('setTitleBar', {
        'geometry': layout.geometry,
        'layoutId': ++_layout,
        'mode': rect == null ? 'native' : 'overlay',
        'height': rect == null ? 0.0 : layout.height,
        'appearance': layout.dark ? 'dark' : 'light',
        'background': layout.background,
        'drag': rect == null
            ? null
            : {
                'left': rect.left,
                'top': rect.top,
                'right': rect.right,
                'bottom': rect.bottom,
              },
      }),
    );
  }

  Future<WindowSnapshot> resolve(int id, String action) async {
    try {
      _apply(await _invoke('resolveClose', {'id': id, 'action': action}));
    } on WindowFailure catch (e) {
      if (e.code != 'timeout') rethrow;
      await refresh();
      if (value!.phase == 'deciding')
        throw const WindowFailure('outcome_unknown');
    }
    final state = value!;
    if (action == 'tray' &&
        (state.tray != 'registered' || state.presentation != 'hidden')) {
      throw const WindowFailure('tray_unavailable');
    }
    if (action == 'exit' && state.phase != 'stopping')
      throw const WindowFailure('outcome_unknown');
    return state;
  }

  Future<String?> _choose(String method, [String? name]) async {
    final id = ++_pick;
    final result = await _invoke(method, {
      'id': id,
      if (name != null) 'name': name,
    }, null);
    if (result == null || _closed || id != _pick) return null;
    if (result is! String || result.isEmpty || !File(result).isAbsolute) {
      throw const WindowFailure('picker_failed');
    }
    return result;
  }

  ClientPlatform platform() {
    final caps = value!.capabilities;
    return ClientPlatform(
      requestExit: requestExit,
      writeClipboard: (text) => Clipboard.setData(ClipboardData(text: text)),
      chooseFiles: !caps.contains('pickFile')
          ? null
          : () async {
              final path = await _choose('pickFile');
              if (path == null) return const [];
              final file = File(path);
              return [
                PickedFile(
                  file.uri.pathSegments.last,
                  await file.length(),
                  file.readAsBytes,
                ),
              ];
            },
      saveBytes: !caps.contains('saveFile')
          ? null
          : (name, bytes) async {
              final path = await _choose('saveFile', name);
              if (path == null) throw const ClientFailure('cancelled');
              await File(path).writeAsBytes(bytes, flush: true);
            },
      openLink: !caps.contains('openLink')
          ? null
          : (uri) async {
              if (!const {'http', 'https'}.contains(uri.scheme) ||
                  uri.host.isEmpty ||
                  uri.userInfo.isNotEmpty)
                throw const WindowFailure('denied');
              await _invoke('openLink', {'url': uri.toString()});
            },
    );
  }

  @override
  void dispose() {
    if (value != null)
      unawaited(_invoke('detach').catchError((Object _) => null));
    _closed = true;
    caption.dispose();
    _channel.setMethodCallHandler(null);
    unawaited(_events.close());
    super.dispose();
  }
}
