import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

/// A jump to the estimated end can reveal shorter rows in the next layout.
/// Clamp that idle jump before Flutter starts a spring. A spring would be
/// reported as scrolling and could leave the reader behind the next reply.
class HistoryScrollPhysics extends ScrollPhysics {
  const HistoryScrollPhysics({super.parent});

  @override
  HistoryScrollPhysics applyTo(ScrollPhysics? ancestor) =>
      HistoryScrollPhysics(parent: buildParent(ancestor));

  @override
  double adjustPositionForNewDimensions({
    required ScrollMetrics oldPosition,
    required ScrollMetrics newPosition,
    required bool isScrolling,
    required double velocity,
  }) {
    if (!isScrolling &&
        velocity == 0 &&
        newPosition.pixels == oldPosition.maxScrollExtent &&
        newPosition.pixels > newPosition.maxScrollExtent) {
      return newPosition.maxScrollExtent;
    }
    return super.adjustPositionForNewDimensions(
      oldPosition: oldPosition,
      newPosition: newPosition,
      isScrolling: isScrolling,
      velocity: velocity,
    );
  }
}

/// The conversation uses a sliver on either side of its reading anchor.
class HistorySliver extends SliverList {
  const HistorySliver({super.key, required super.delegate});

  static const seekThreshold = 128;

  @override
  RenderSliverList createRenderObject(BuildContext context) =>
      _HistoryList(childManager: context as SliverMultiBoxAdaptorElement);

  @override
  double? estimateMaxScrollOffset(
    SliverConstraints? constraints,
    int firstIndex,
    int lastIndex,
    double leadingScrollOffset,
    double trailingScrollOffset,
  ) {
    final count = delegate.estimatedChildCount;
    if (count == null || count < seekThreshold) return null;
    // Include the prefix. Extrapolating from just the latest screen of
    // code or short tool rows makes the thumb jump on a long transcript.
    return trailingScrollOffset +
        (count - lastIndex - 1) * (trailingScrollOffset / (lastIndex + 1));
  }
}

class _HistoryList extends RenderSliverList {
  _HistoryList({required super.childManager});

  int? _count;
  double? _width;
  double _extent = 0;

  @override
  void performLayout() {
    final count = childManager.estimatedChildCount;
    if (count != null &&
        count >= HistorySliver.seekThreshold &&
        count == _count &&
        _width == constraints.crossAxisExtent &&
        _extent.isFinite &&
        _extent > 0) {
      _seek(count);
    }
    super.performLayout();
    _count = count;
    _width = constraints.crossAxisExtent;
    _extent = geometry?.scrollExtent ?? 0;
  }

  // Only a disjoint pixel jump can skip unseen rows. A wheel movement,
  // prepend, width change or keyed seek still uses normal sliver layout.
  void _seek(int count) {
    final first = firstChild, last = lastChild;
    if (first == null || last == null || !last.hasSize) return;
    final a = childScrollOffset(first), b = childScrollOffset(last);
    if (a == null || b == null || constraints.remainingCacheExtent == 0) return;
    final start = constraints.scrollOffset + constraints.cacheOrigin;
    final end = start + constraints.remainingCacheExtent;
    final gap = constraints.viewportMainAxisExtent / 2;
    if (end + gap >= a && start <= b + paintExtentOf(last) + gap) return;
    final mean = _extent / count;
    final index = (start / mean).floor().clamp(0, count - 1);
    if (index >= indexOf(first) - 6 && index <= indexOf(last) + 6) return;
    collectGarbage(childCount, 0);
    if (end >= _extent && start > 0) {
      // From the far edge measure backwards. The last row may be taller
      // than an entire viewport, so its top is not a suitable end anchor.
      if (addInitialChild(index: count - 1)) {
        final tail = firstChild!;
        tail.layout(constraints.asBoxConstraints(), parentUsesSize: true);
        final data = tail.parentData! as SliverMultiBoxAdaptorParentData;
        data.layoutOffset = (_extent - paintExtentOf(tail)).clamp(0, _extent);
      }
    } else {
      addInitialChild(index: index, layoutOffset: index * mean);
    }
  }
}
