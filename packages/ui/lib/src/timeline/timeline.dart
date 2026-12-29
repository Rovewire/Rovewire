/// Shared, transport-independent conversation reader.
export 'model.dart'
    show
        TimelineData,
        TimelineItem,
        TimelineMessage,
        TimelineMedia,
        TimelineGroup,
        TimelineStep,
        TimelineChange,
        TimelineNotice,
        TimelineTurn,
        TimelineTask;
export 'conversation.dart' show ConversationTimeline, TimelineController;
export 'changes.dart' show ChangeReader, ChangeFile, ChangeSummary, ChangeDiff;
export 'markdown.dart'
    show ReadingDocument, ReadingBlock, MarkdownCache, FileReference;
