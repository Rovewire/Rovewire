import 'dart:async';
import 'dart:collection';
import 'dart:math' as math;

import 'package:flutter/gestures.dart'
    show PointerScrollEvent, PointerSignalEvent;
import 'package:flutter/rendering.dart' show RenderParagraph, ScrollDirection;
import 'package:flutter/services.dart'
    show HardwareKeyboard, LogicalKeyboardKey;
import 'package:markdown/markdown.dart' as md;
import '../core/drafts.dart' show readingBookmark;
import '../core/json.dart';
import '../design/components.dart';
import 'changes.dart';
import 'history_sliver.dart';
import 'markdown.dart';
import 'model.dart';

part 'messages.dart';
part 'stream_tail.dart';
part 'rich_text.dart';
part 'process.dart';
part 'change_card.dart';
part 'navigation.dart';
part 'viewport.dart';
part 'earlier_history.dart';

/// One controller per conversation pane. Keep it across session switches.
/// It owns only local reading positions and commands, never session data.
class TimelineController {
  _ConversationState? _state;
  final _positions = LinkedHashMap<String, _Bookmark>();
  Json? _staged;
  Json _last = const {'v': 1, 'follow': true};

  /// The caller scopes this to an authorized, stable session key. This
  /// record contains no binding, message text, permissions or search state.
  Json readBookmark() => Map.of(_staged ?? _state?._bookmark() ?? _last);

  /// May be called before the pane mounts. A preceding page is requested
  /// only while the same view is active. Unavailable anchors follow the tail.
  void restoreBookmark(Json value) {
    _staged = readingBookmark(value);
    _state?._restore();
  }

  bool get attached => _state?.mounted == true;
  bool get searching => _state?._searching ?? false;
  int get matchCount => _state?._matches.length ?? 0;
  bool get unread => _state?._unread ?? false;
  bool get following => _state?._following ?? true;

  void openSearch([String? query]) => _state?._openSearch(query);
  void closeSearch() => _state?._closeSearch();
  void nextMatch({bool backwards = false}) => _state?._next(backwards);
  void scrollToBottom() => _state?._bottom();
  bool locateMessage({String? cursor, int? ordinal}) =>
      _state?._locateMessage(cursor, ordinal) ?? false;
  bool locateEvent({
    String? cursor,
    String? callId,
    Object? seq,
    int? fileIndex,
  }) =>
      _state?._locateEvent(cursor, callId, seq?.toString(), fileIndex) ?? false;

  void dispose() {
    _positions.clear();
    _last = const {'v': 1, 'follow': true};
    _staged = null;
    _state = null;
  }
}

/// Pass the entire conversation viewport. The reader aligns the column and
/// owns its vertical scrollable. Its caller owns both controllers.
class ConversationTimeline extends StatefulWidget {
  const ConversationTimeline({
    super.key,
    required this.data,
    required this.controller,
    required this.onOlder,
    this.onSeekHistory,
    this.onContinueHistory,
    required this.onChanges,
    required this.onMedia,
    required this.onLink,
    required this.onQuote,
    this.timelineController,
    this.onBookmarkChanged,
    this.loadingOlder = false,
    this.onCopy,
    this.onSwitchModel,
    this.onRemoveSteer,
    this.mediaBuilder,
    this.outgoing,
    this.emptyMessage,
  });

  final TimelineData data;
  final ScrollController controller;
  final TimelineController? timelineController;
  final ValueChanged<Json>? onBookmarkChanged;
  final Future<void> Function() onOlder;
  final Future<void> Function(String cursor)? onSeekHistory;
  final Future<void> Function()? onContinueHistory;

  /// Calls summary with {seq} and diff with {seq, index}. The caller binds
  /// the session and adds the action to the changes request.
  final Future<Json> Function(String action, Json payload) onChanges;
  final ValueChanged<Json> onMedia;
  final ValueChanged<String> onLink, onQuote;
  final bool loadingOlder;
  final Future<void> Function(String text)? onCopy;
  final VoidCallback? onSwitchModel;
  final ValueChanged<String>? onRemoveSteer;
  final Widget Function(BuildContext context, TimelineMedia media)?
  mediaBuilder;

  /// Local submissions and recovery controls belong to the send coordinator.
  final Widget? outgoing;
  final String? emptyMessage;

  @override
  State<ConversationTimeline> createState() => _ConversationState();
}
