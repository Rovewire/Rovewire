// Use the SDK test scaffold across the same Flutter and Flutter-OH range as the UI.
// ignore: deprecated_member_use
import 'package:flutter/material.dart' show Material, MaterialApp;
import 'package:flutter/widgets.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

import '../shared/lib/caption.dart';
import '../shared/lib/window_channel.dart';
import '../windows/caption_buttons.dart';

void main() {
  testWidgets(
    'caption preserves drag space and aligns actions across DPI, zoom and maximization',
    (t) async {
      final messenger = t.binding.defaultBinaryMessenger;
      const method = MethodChannel('rovewire/window.v1');
      final channel = WindowChannel();
      final theme = ValueNotifier(RwTokens());
      final actions = <String>[];
      var width = 1200.0, sequence = 0;
      var maximized = false, contrast = false;
      var toolsInSidebar = false;
      Fields? layout;
      Fields state() => {
        'v': 1,
        'epoch': 1,
        'seq': ++sequence,
        'phase': 'ready',
        'presentation': 'visible',
        'capabilities': ['overlay'],
        'maximized': maximized,
        'frame': {
          'mode': contrast ? 'native' : 'overlay',
          'geometry': sequence,
          'highContrast': contrast,
          'safe': {
            'left': 0,
            'right': width,
            'top': maximized ? 0 : 8,
            'minHeight': 32,
          },
        },
      };
      messenger.setMockMethodCallHandler(method, (call) async {
        final body = call.arguments as Fields;
        switch (call.method) {
          case 'attach':
          case 'getState':
            return state();
          case 'setTitleBar':
            layout = body;
            return {...state(), 'seq': 1};
          case 'captionAction':
            actions.add(body['action'] as String);
            return null;
          default:
            return null;
        }
      });
      addTearDown(() {
        theme.dispose();
        channel.dispose();
        messenger.setMockMethodCallHandler(method, null);
        t.view.resetPhysicalSize();
        t.view.resetDevicePixelRatio();
      });
      await channel.attach();
      final group = Object();
      void noop() {}
      Finder key(String suffix) => find.byKey(ValueKey('caption-$suffix'));
      Future<void> render(
        double logicalWidth,
        double dpi,
        double zoom,
        double text,
      ) async {
        width = logicalWidth;
        t.view.devicePixelRatio = dpi;
        final screen = Size(width, 630);
        t.view.physicalSize = screen * dpi;
        await channel.refresh();
        theme.value = RwTokens(dark: maximized, highContrast: contrast);
        final commands = WorkbenchCommands(
          search: () => actions.add('search'),
          newSession: noop,
          addDirectory: noop,
          settings: noop,
          diagnostics: noop,
          toggleSidebar: () => actions.add('sidebar'),
          panelGroup: group,
          zoom: (_) {},
          scale: zoom,
          sidebarOpen: true,
          sidebarToolsVisible: toolsInSidebar,
          back: noop,
          forward: noop,
        );
        await t.pumpWidget(
          MaterialApp(
            home: ValueListenableBuilder(
              valueListenable: theme,
              builder: (_, tokens, child) =>
                  RwTheme(tokens: tokens, child: child!),
              child: Material(
                child: FittedBox(
                  fit: BoxFit.fill,
                  child: SizedBox.fromSize(
                    size: screen / zoom,
                    child: MediaQuery(
                      data: MediaQueryData(
                        size: screen / zoom,
                        devicePixelRatio: dpi,
                        textScaler: TextScaler.linear(text),
                      ),
                      child: Column(
                        children: [
                          DesktopCaption(
                            window: channel,
                            commands: commands,
                            controls: windowsControls,
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        await t.pumpAndSettle();
        expect(t.takeException(), isNull);
        expect(find.byType(RovewireMark), findsNothing);
        expect(find.text('Rovewire'), findsNothing);
        expect(find.text('搜索'), findsNothing);
        expect(key('search'), toolsInSidebar ? findsNothing : findsOneWidget);
        expect(
          find.byTooltip('收起左侧栏'),
          toolsInSidebar ? findsNothing : findsOneWidget,
        );
      }

      for (final dpi in [1.0, 1.25, 1.5, 2.0]) {
        for (final zoom in [.8, 1.0, 1.5]) {
          maximized = zoom != 1;
          for (final size in [448.0, 1200.0, 1536.0]) {
            await render(size, dpi, zoom, zoom == 1 ? 1 : 2);
            expect(layout?['mode'], 'overlay');
            final drag = layout!['drag'] as Fields;
            final search = t.getRect(key('search'));
            final min = t.getRect(key('minimize'));
            final close = t.getRect(key('close'));
            expect(close.right, closeTo(width, .01));
            expect(min.left, closeTo(drag['right'] as double, .01));
            expect(
              (drag['left'] as double),
              greaterThanOrEqualTo(search.right),
            );
            expect(
              min.left - (drag['left'] as double),
              greaterThanOrEqualTo(64),
            );
            for (final button in ['minimize', 'maximize', 'close']) {
              final rect = t.getRect(key(button));
              expect(rect.center.dy, closeTo(search.center.dy, .01));
              expect(rect.width, greaterThanOrEqualTo(39.99));
              expect(rect.height, closeTo(layout!['height'] as double, .01));
            }
          }
        }
      }
      maximized = false;
      toolsInSidebar = true;
      await render(980, 1.25, 1, 1);
      toolsInSidebar = false;
      await render(980, 1.25, 1, 1);
      // Only the inherited theme changes. The host sends no geometry event.
      final geometry = layout!['geometry'];
      for (final tokens in [
        RwTokens(dark: true),
        RwTokens(
          dark: true,
          appearance: const {
            'dark': {'background': '#152637'},
          },
        ),
        RwTokens(),
        RwTokens(appearance: const {'preset': 'paper'}),
      ]) {
        final previous = layout!['layoutId'] as int;
        theme.value = tokens;
        await t.pumpAndSettle();
        expect(t.widget<ColoredBox>(key('background')).color, tokens.l1);
        expect(layout!['background'], tokens.l1.toARGB32() & 0xffffff);
        expect(layout!['appearance'], tokens.dark ? 'dark' : 'light');
        expect(layout!['geometry'], geometry);
        expect(layout!['layoutId'], greaterThan(previous));
      }
      for (final button in ['search', 'minimize', 'maximize', 'close']) {
        await t.tap(key(button));
        await t.pumpAndSettle();
      }
      expect(actions, ['search', 'minimize', 'maximize', 'close']);
      contrast = true;
      await render(388, 1.5, 1.5, 2);
      expect(layout?['mode'], 'native');
      expect(layout?['drag'], isNull);
      expect(key('maximize'), findsNothing);
    },
  );
}
