import '../core/json.dart';
import '../design/components.dart';
import 'composer_data.dart';
import 'dock.dart';
import 'editor.dart' show ComposerEditorState;

export 'attachments.dart' show AttachmentPolicy, ComposerAttachment;
export 'composer_data.dart' show ComposerData;

/// The caller binds actions, drafts and attachment grants to this exact session.
/// It assigns request IDs, installs readbacks and resolves uncertain receipts.
class ConversationComposer extends StatefulWidget {
  const ConversationComposer({
    super.key,
    required this.data,
    required this.controller,
    required this.focusNode,
    required this.onAction,
    required this.onAttach,
    required this.attachments,
    required this.onRemoveAttachment,
    this.busy = false,
    this.connected = true,
    this.onOpenAttachment,
    this.onRefresh,
    this.onLocalCommand,
    this.localCommands = const {},
    this.recoveryRevision = 0,
  });

  final ComposerData data;
  final TextEditingController controller;
  final FocusNode focusNode;
  final Future<Json> Function(String op, Json payload) onAction;

  /// The picker publishes the new list through [attachments]. Empty means cancel.
  final Future<List<Json>> Function() onAttach;
  final List<Json> attachments;
  final void Function(int index) onRemoveAttachment;
  final void Function(int index)? onOpenAttachment;
  final Future<void> Function()? onRefresh;
  final bool busy;
  final bool connected;

  /// Only commands explicitly offered by the workbench can cross this boundary.
  /// Keys omit the slash. The draft-only clear command is built in.
  final Map<String, String> localCommands;
  final void Function(String command)? onLocalCommand;

  /// Advance after the owner has reconciled an uncertain write for this binding.
  final int recoveryRevision;

  @override
  ConversationComposerState createState() => ConversationComposerState();
}

class ConversationComposerState extends State<ConversationComposer> {
  var _editorKey = GlobalKey<ComposerEditorState>();

  @override
  void didUpdateWidget(ConversationComposer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.data.binding != widget.data.binding) {
      _editorKey = GlobalKey<ComposerEditorState>();
    }
  }

  /// Open and focus the current binding's model directory. A timeline notice
  /// can pass its captured [ComposerData.binding] to reject stale callbacks.
  /// Opening never selects a model or retries the failed message.
  bool openModelPicker({String? expectedBinding}) {
    if (!mounted ||
        (expectedBinding != null && expectedBinding != widget.data.binding))
      return false;
    return _editorKey.currentState?.openModelPicker() ?? false;
  }

  @override
  Widget build(BuildContext context) => ComposerDock(
    key: ValueKey(widget.data.binding),
    owner: widget,
    editorKey: _editorKey,
  );
}
