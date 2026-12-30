/// The shared application. Hosts supply transport, private storage and
/// optional system capabilities through the client contract.
library;

export 'client.dart';
export 'src/settings/settings_data.dart' show AgentManagementFactory;
export 'src/app/application.dart' show RovewireApp, prepareRovewire;
export 'src/app/runtime.dart' show WorkbenchRuntime;
export 'src/app/commands.dart' show WorkbenchCommands, DesktopBar;
export 'src/design/overlay.dart' show showSheet;
export 'src/design/components.dart'
    show
        RwTheme,
        RwTokens,
        RwContext,
        RwAction,
        RwIconButton,
        RwButton,
        RovewireMark,
        AgentBadge,
        LucideIcons;
