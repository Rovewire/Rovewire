/// Bound workspace views. Supply an authorized catalog mount and the current
/// subscription. The caller owns navigation, transport and system actions.
export 'data.dart'
    show WorkspaceData, WorkspaceLocation, WorkspaceAction, WorkspaceTab;
export 'panel.dart'
    show
        WorkspacePanel,
        WorkspaceContext,
        WorkspaceChanges,
        workspaceDrawerContexts;
