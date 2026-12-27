import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/composer/composer.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';

import 'fixtures.dart';

typedef Call = ({String op, Json body});

class Harness {
  Harness(this.tester, {Json? snapshot}) : raw = snapshot ?? session() {
    tester.view.devicePixelRatio = 1;
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox.shrink());
      controller.dispose();
      focus.dispose();
      tester.view.resetDevicePixelRatio();
      tester.view.resetPhysicalSize();
    });
  }
  final WidgetTester tester;
  final composerKey = GlobalKey<ConversationComposerState>();
  final controller = TextEditingController();
  final focus = FocusNode();
  final calls = <Call>[];
  final files = <Json>[];
  final locals = <String>[];
  final opened = <int>[];
  Json raw;
  bool busy = false, connected = true, dark = false;
  bool reducedMotion = true, systemReduced = false;
  double scale = 1;
  int recovery = 0;
  Size size = const Size(1200, 760);
  Json? appearance;
  Future<Json> Function(String, Json)? handler;
  Future<List<Json>> Function()? attachment;
  final box = find.byKey(const ValueKey('composer-box'));
  Finder get input => find.byType(TextField);
  Finder get send => find.byTooltip('发送 (Enter)');
  Iterable<Call> get writes => calls.where(
    (call) =>
        call.op != 'candidates' &&
        !{'catalog', 'list'}.contains(call.body['action']),
  );

  Future<void> render({bool settle = true}) async {
    tester.view.physicalSize = size;
    final theme = RwTokens(
      dark: dark,
      reducedMotion: reducedMotion,
      appearance: appearance ?? const {},
    );
    await tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(
            size: size,
            disableAnimations: systemReduced,
            textScaler: TextScaler.linear(scale),
          ),
          child: RwTheme(
            tokens: theme,
            child: Scaffold(
              backgroundColor: theme.l0,
              body: Align(
                alignment: Alignment.bottomRight,
                child: SizedBox(
                  width: size.width >= 1100 ? size.width - 268 : size.width,
                  child: Column(
                    children: [
                      const Spacer(),
                      ConversationComposer(
                        key: composerKey,
                        data: ComposerData.fromSnapshot(raw),
                        controller: controller,
                        focusNode: focus,
                        connected: connected,
                        busy: busy,
                        recoveryRevision: recovery,
                        onAction: (op, body) async {
                          calls.add((op: op, body: body));
                          if (handler != null) return handler!(op, body);
                          if (op == 'candidates')
                            return {'supported': true, 'candidates': []};
                          return accepted;
                        },
                        onAttach: () async =>
                            attachment == null ? <Json>[] : await attachment!(),
                        onOpenAttachment: opened.add,
                        attachments: files,
                        onRemoveAttachment: files.removeAt,
                        localCommands: const {'diag': '打开或关闭连接与诊断'},
                        onLocalCommand: locals.add,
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
    if (settle) await tester.pumpAndSettle();
  }

  Future<void> type(String text) async {
    await tester.enterText(input, text);
    await tester.pumpAndSettle();
  }

  Future<void> tap(Finder finder) async {
    await tester.tap(finder);
    await tester.pumpAndSettle();
  }

  Future<void> click(String label) => tap(find.text(label));
}
