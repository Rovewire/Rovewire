import 'dart:async';
import 'dart:io';
import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

import 'caption.dart';
import 'channel.dart';
import 'close.dart';
import 'profile.dart';
import 'window_channel.dart';

class DesktopApp extends StatefulWidget {
  const DesktopApp({
    super.key,
    required this.window,
    required this.runtime,
    required this.controls,
  });
  final WindowControls controls;
  final WindowChannel window;
  final WorkbenchRuntime runtime;
  @override
  State<DesktopApp> createState() => _DesktopState();
}

class _DesktopState extends State<DesktopApp> {
  final nav = GlobalKey<NavigatorState>();
  WindowChannel get window => widget.window;
  WorkbenchRuntime get runtime => widget.runtime;
  late final StreamSubscription<WindowEvent> _events;
  WorkbenchCommands? _commands;
  int _last = 0;
  bool _working = false, _block = false, _visible = false;

  @override
  void initState() {
    super.initState();
    _events = window.events.listen(_event);
    _visible = window.value!.visible;
    window.addListener(_visibility);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final pending = window.value?.pending;
      if (pending != null) _event(Closing(pending));
    });
  }

  void _event(WindowEvent event) {
    if (!mounted) return;
    switch (event) {
      case SettingsRequested():
        if (!_working) {
          nav.currentState?.popUntil((route) => route.isFirst);
          _commands?.settings();
        }
      case Closing(:final request):
        if (!_working && request.id > _last) {
          _last = request.id;
          unawaited(_decide(request));
        }
      case SessionEnding(:final phase):
        if (phase != 'cancelled')
          unawaited(runtime.flush().catchError((Object _) {}));
      case ExitResult(:final status):
        if (status != 'completed') setState(() => _block = false);
    }
  }

  void _visibility() {
    final state = window.value!;
    if (_visible == state.visible || state.phase == 'stopping') return;
    _visible = state.visible;
    runtime.sessions.visibility(_visible);
    if (!_visible) {
      runtime.tasks.visibility(false);
      unawaited(runtime.flush().catchError((Object _) {}));
      if (state.tray == 'registered') {
        unawaited(_cancelInvitation());
      }
    }
  }

  Future<void> _cancelInvitation() async {
    try {
      await runtime.cancelPendingPairing();
    } on ClientFailure {
      // A closed subscription also revokes its pending invitation.
    }
  }

  Future<CloseChoice> _ask(ExitImpact impact, String kind) async {
    if (!window.value!.visible) await window.show();
    final ctx = nav.currentState?.overlay?.context;
    if (ctx == null || !ctx.mounted) return cancelChoice;
    return chooseClose(ctx, impact, kind);
  }

  Future<void> _decide(CloseRequest request) async {
    _working = true;
    final preferences = runtime.preferences;
    final preference = string(preferences.value['closeBehavior'], 'ask');
    bool rollback = false;
    try {
      final impact = request.source == 'window' && preference == 'tray'
          ? const ExitImpact(tasks: 0, pending: 0, online: 0, known: false)
          : await ExitImpact.read(runtime);
      if (!mounted) return;
      final policy = closePolicy(request, preference, impact);
      var choice = policy == 'ask' || policy == 'confirm'
          ? await _ask(impact, policy)
          : (action: policy, remember: false);
      if (choice.action == 'tray') {
        try {
          await window.resolve(request.id, 'tray');
        } on WindowFailure catch (e) {
          if (e.code != 'tray_unavailable') rethrow;
          choice = await _ask(await ExitImpact.read(runtime), 'fallback');
        }
        if (choice.action == 'tray') {
          if (choice.remember)
            await preferences.update({'closeBehavior': 'tray'});
          return;
        }
      }
      if (choice.action == 'exit') {
        if (!mounted) return;
        setState(() => _block = true);
        FocusManager.instance.primaryFocus?.unfocus();
        await runtime.flush();
        if (choice.remember) {
          await preferences.update({'closeBehavior': 'exit'});
          rollback = true;
        }
      }
      await window.resolve(request.id, choice.action);
    } catch (_) {
      if (!mounted) return;
      if (rollback) {
        try {
          await preferences.update({'closeBehavior': preference});
        } catch (_) {}
      }
      setState(() => _block = false);
      try {
        await window.refresh();
        if (window.value!.phase == 'stopping') return;
        if (window.value!.pending?.id == request.id)
          await window.resolve(request.id, 'cancel');
        await window.show();
      } on WindowFailure {
        /* Keep an actionable message in the workbench. */
      }
      final ctx = nav.currentState?.overlay?.context;
      if (ctx != null && ctx.mounted) {
        await showSheet<void>(
          ctx,
          title: '未能完成窗口操作',
          builder: (_) => const Text('请检查草稿保存状态和本机服务，然后重试。'),
        );
      }
    } finally {
      _working = false;
    }
  }

  @override
  void dispose() {
    window.removeListener(_visibility);
    unawaited(_events.cancel());
    window.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AbsorbPointer(
    absorbing: _block,
    child: ExcludeFocus(
      excluding: _block,
      child: RovewireApp(
        runtime: runtime,
        navigatorKey: nav,
        desktopBar: (_, commands) {
          _commands = commands;
          return DesktopCaption(
            window: window,
            commands: commands,
            controls: widget.controls,
          );
        },
      ),
    ),
  );
}

Future<void> runDesktop(WindowControls controls) async {
  WidgetsFlutterBinding.ensureInitialized();
  prepareRovewire();
  final host = WindowChannel();
  await host.attach();
  late final WorkbenchRuntime runtime;
  runtime = WorkbenchRuntime(
    localAgents: localAgents,
    channel: DesktopChannel(
      onCompletion: () => unawaited(
        host.notifyCompletion(
          runtime.preferences.value['agentCompletionNotification'],
        ),
      ),
    ),
    storage: DesktopProfile(Directory.current),
    platform: host.platform(),
  );
  await runtime.preferencesReady;
  runApp(DesktopApp(window: host, runtime: runtime, controls: controls));
}
