import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'browser_channel.dart';
import 'platform.dart';

Future<void> runWeb({required AgentManagementFactory? localAgents}) async {
  WidgetsFlutterBinding.ensureInitialized();
  prepareRovewire();
  preserveEditorFocus();
  LicenseRegistry.addLicense(() async* {
    yield LicenseEntryWithLineBreaks([
      'Roboto',
    ], await rootBundle.loadString('fonts/Roboto_LICENSE.txt'));
    yield LicenseEntryWithLineBreaks([
      'Noto Color Emoji',
    ], await rootBundle.loadString('fonts/NotoEmoji_LICENSE.txt'));
  });
  final runtime = WorkbenchRuntime(
    localAgents: localAgents,
    channel: BrowserChannel(),
    storage: BrowserStorage(),
    platform: browserPlatform(),
  );
  await runtime.preferencesReady;
  runApp(RovewireApp(runtime: runtime));
}
