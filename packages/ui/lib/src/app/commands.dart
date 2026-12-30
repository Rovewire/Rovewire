import 'package:flutter/widgets.dart';

/// Shared navigation actions. The platform owns native caption geometry.
class WorkbenchCommands {
  const WorkbenchCommands({
    required this.newSession,
    required this.search,
    required this.addDirectory,
    required this.settings,
    required this.diagnostics,
    required this.toggleSidebar,
    required this.panelGroup,
    required this.zoom,
    required this.scale,
    required this.sidebarOpen,
    this.sidebarToolsVisible = false,
    this.back,
    this.forward,
    this.find,
  });
  final VoidCallback newSession,
      search,
      addDirectory,
      settings,
      diagnostics,
      toggleSidebar;
  final VoidCallback? back, forward, find;
  final ValueChanged<double> zoom;
  final double scale;
  final bool sidebarOpen;
  final bool sidebarToolsVisible;

  /// Use this TapRegion group for caption buttons that change the columns.
  final Object panelGroup;
}

typedef DesktopBar =
    Widget Function(BuildContext context, WorkbenchCommands commands);
