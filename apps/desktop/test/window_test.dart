import 'dart:async';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import '../shared/lib/window_channel.dart';
import '../shared/lib/close.dart';

const idle = ExitImpact(tasks: 0, pending: 0, online: 0, known: true);
const busy = ExitImpact(tasks: 1, pending: 2, online: 1, known: true);
const paired = ExitImpact(tasks: 0, pending: 0, online: 1, known: true);
const unknown = ExitImpact(tasks: 0, pending: 0, online: 0, known: false);
const close = (id: 1, source: 'window');
const trayExit = (id: 2, source: 'trayExit');
const settingsExit = (id: 3, source: 'settingsExit');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'an explicit quit bypasses saved close behavior but never ignores active work',
    () {
      for (final source in [settingsExit, trayExit]) {
        for (final pref in ['ask', 'exit', 'tray', 'corrupt']) {
          expect(closePolicy(source, pref, paired), 'exit');
          expect(closePolicy(source, pref, busy), 'confirm');
          expect(closePolicy(source, pref, unknown), 'confirm');
        }
      }
      expect(closePolicy(close, 'tray', busy), 'tray');
      expect(closePolicy(close, 'corrupt', idle), 'ask');
      expect(closePolicy(close, 'ask', busy), 'ask');
      expect(closePolicy(close, 'exit', busy), 'confirm');
      expect(closePolicy(close, 'exit', paired), 'exit');
    },
  );

  test(
    'completion preferences apply while hidden without restoring the window',
    () async {
      final channel = WindowChannel();
      const method = MethodChannel('rovewire/window.v1');
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      final calls = <Object?>[];
      messenger.setMockMethodCallHandler(method, (call) async {
        if (call.method == 'attach')
          return {
            'v': 1,
            'seq': 1,
            'epoch': 9,
            'presentation': 'hidden',
            'phase': 'ready',
            'frame': {'geometry': 1},
            'tray': 'registered',
            'capabilities': ['completionNotification'],
          };
        expect(call.method, 'notifyCompletion');
        calls.add(call.arguments);
        if (calls.length == 2)
          throw PlatformException(code: 'host_unavailable');
        return true;
      });
      addTearDown(() {
        channel.dispose();
        messenger.setMockMethodCallHandler(method, null);
      });
      await channel.attach();
      for (final mode in [null, 'never', 'always', 'unfocused', 'invalid']) {
        await channel.notifyCompletion(mode);
      }
      expect(calls, [
        for (final mode in ['unfocused', 'always', 'unfocused', 'unfocused'])
          {'epoch': 9, 'mode': mode},
      ]);
      expect(channel.value!.presentation, 'hidden');
    },
  );

  test(
    'a delayed response cannot roll back tray state or cross a reattach',
    () async {
      final channel = WindowChannel();
      const method = MethodChannel('rovewire/window.v1');
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      final delayed = Completer<Object?>();
      Json state(int n, {bool hidden = false, int epoch = 1}) => {
        'v': 1,
        'seq': n,
        'epoch': epoch,
        'presentation': hidden ? 'hidden' : 'visible',
        'tray': hidden ? 'registered' : 'absent',
        'phase': 'ready',
        'frame': {'geometry': n},
      };
      messenger.setMockMethodCallHandler(
        method,
        (c) async => switch (c.method) {
          'attach' => state(1),
          'getState' => delayed.future,
          'resolveClose' => state(3, hidden: true),
          'show' => state(9, epoch: 2),
          _ => null,
        },
      );
      addTearDown(() {
        channel.dispose();
        messenger.setMockMethodCallHandler(method, null);
      });
      await channel.attach();
      final pending = channel.refresh();
      await channel.resolve(1, 'tray');
      delayed.complete(state(2));
      await pending;
      expect(channel.value!.presentation, 'hidden');
      await channel.show();
      expect(channel.value!.seq, 3);
      expect(channel.value!.visible, isFalse);
    },
  );
}
