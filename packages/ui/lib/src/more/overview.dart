import 'dart:math' as math;

import '../design/components.dart';
import 'usage.dart';

class TokenOverview extends StatefulWidget {
  const TokenOverview({super.key, required this.load});

  /// Cumulative snapshots over local calendar dates, with an exclusive end.
  final Stream<List<TokenDay>> Function(DateTime start, DateTime end) load;

  @override
  State<TokenOverview> createState() => _TokenOverviewState();
}

class _TokenOverviewState extends State<TokenOverview> {
  final _scroll = RwScrollController();
  int _days = 30;
  late DateTimeRange _range;
  late Stream<List<TokenDay>> _usage;

  @override
  void initState() {
    super.initState();
    _read();
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _read() {
    if (_days != 0) {
      final today = DateUtils.dateOnly(DateTime.now());
      _range = DateTimeRange(
        start: DateUtils.addDaysToDate(today, 1 - _days),
        end: today,
      );
    }
    _usage = widget.load(_range.start, DateUtils.addDaysToDate(_range.end, 1));
  }

  Future<void> _select(int days) async {
    if (days == 0) {
      final picked = await showDateRangePicker(
        context: context,
        firstDate: DateTime(1970),
        lastDate: DateTime.now(),
        initialDateRange: _range,
        helpText: '选择统计时间',
        saveText: '确定',
      );
      if (!mounted || picked == null) return;
      _range = picked;
    }
    setState(() {
      _days = days;
      _read();
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final compact = MediaQuery.sizeOf(context).width <= 780;
    final periods = Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      spacing: 2,
      children: [
        for (final (days, name) in const [
          (1, '今天'),
          (7, '近 7 天'),
          (30, '近 30 天'),
          (0, '自定义'),
        ])
          RwAction(
            selected: days == _days,
            foreground: days == _days ? t.accentBright : t.secondary,
            onPressed: () => _select(days),
            child: Padding(
              padding: EdgeInsets.symmetric(
                horizontal: 9,
                vertical: compact ? 10 : 6,
              ),
              child: Text(name, style: TextStyle(fontSize: t.uiSize - 1)),
            ),
          ),
      ],
    );
    return SingleChildScrollView(
      controller: _scroll,
      padding: EdgeInsets.symmetric(
        horizontal: compact ? 16 : 32,
        vertical: compact ? 16 : 26,
      ),
      child: Center(
        child: ConstrainedBox(
          constraints: BoxConstraints(maxWidth: t.readingWidth + 100),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Wrap(
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                runSpacing: 10,
                spacing: 16,
                children: [
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        'Token 用量',
                        style: TextStyle(
                          color: t.text,
                          fontSize: t.bodySize + 6,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(width: 8),
                      RwIconButton(
                        tooltip: '刷新用量',
                        icon: LucideIcons.refreshCw,
                        size: 15,
                        onPressed: () => setState(_read),
                      ),
                    ],
                  ),
                  periods,
                ],
              ),
              const SizedBox(height: 10),
              Text(
                '${_period(_range.start, _range.end, year: true)} · 本机已连接的 Agent',
                style: TextStyle(color: t.muted, fontSize: t.captionSize),
              ),
              StreamBuilder<List<TokenDay>>(
                // A range switch must not display the previous snapshot while
                // waiting for the first page of the new range.
                key: ObjectKey(_usage),
                stream: _usage,
                builder: (context, result) {
                  if (result.hasError) {
                    return Center(
                      child: RwAction(
                        onPressed: () => setState(_read),
                        child: Padding(
                          padding: const EdgeInsets.all(10),
                          child: Text(
                            '无法读取用量，点此重试',
                            style: TextStyle(color: t.secondary),
                          ),
                        ),
                      ),
                    );
                  }
                  final reading =
                      result.connectionState != ConnectionState.done;
                  final rows = result.data ?? const <TokenDay>[];
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      SizedBox(
                        height: 30,
                        child: reading
                            ? Row(
                                children: [
                                  const RwRunningRing(),
                                  const SizedBox(width: 6),
                                  Text(
                                    '汇总中',
                                    style: TextStyle(
                                      color: t.muted,
                                      fontSize: t.captionSize,
                                    ),
                                  ),
                                ],
                              )
                            : null,
                      ),
                      if (!reading || rows.isNotEmpty)
                        _UsageReport(range: _range, records: rows),
                    ],
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }
}

// Calendar-day offsets must not lose a day across a daylight saving boundary.
int _ordinal(DateTime d) =>
    DateTime.utc(d.year, d.month, d.day).millisecondsSinceEpoch ~/
    Duration.millisecondsPerDay;

String _period(DateTime a, DateTime b, {bool year = false}) {
  String date(DateTime d) => '${year ? '${d.year}/' : ''}${d.month}/${d.day}';
  return DateUtils.isSameDay(a, b) ? date(a) : '${date(a)} – ${date(b)}';
}

String _short(int n) {
  if (n < 10000) return n.toString();
  final unit = n >= 100000000 ? 100000000 : 10000;
  final value = (n / unit)
      .toStringAsFixed(2)
      .replaceFirst(RegExp(r'\.?0+$'), '');
  return '$value${unit == 10000 ? '万' : '亿'}';
}

String _grouped(int value) => value.toString().replaceAllMapped(
  RegExp(r'(\d)(?=(\d{3})+$)'),
  (match) => '${match[1]},',
);

String _share(int value, int total) {
  final percent = value / total * 100;
  if (percent > 0 && percent < 0.1) return '<0.1%';
  if (percent > 99.9 && percent < 100) return '>99.9%';
  return '${percent.toStringAsFixed(1)}%';
}

class _UsageReport extends StatelessWidget {
  const _UsageReport({required this.range, required this.records});

  final DateTimeRange range;
  final List<TokenDay> records;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final start = _ordinal(range.start);
    final length = _ordinal(range.end) - start + 1;
    final daily = <int, int>{};
    final agents = <String, int>{};
    var total = 0;
    for (final item in records) {
      final day = _ordinal(item.day) - start;
      if (day < 0 || day >= length || item.tokens <= 0) continue;
      daily[day] = (daily[day] ?? 0) + item.tokens;
      final name = switch (item.agent) {
        'codex' => 'Codex',
        'claude-code' => 'Claude Code',
        'pi' => 'Pi',
        _ => item.agent,
      };
      agents[name] = (agents[name] ?? 0) + item.tokens;
      total += item.tokens;
    }
    if (total == 0) {
      return Padding(
        padding: const EdgeInsets.only(top: 36),
        child: Text(
          '所选时间内，本机已连接的 Agent 暂无 Token 记录',
          textAlign: TextAlign.center,
          style: TextStyle(color: t.muted, fontSize: t.uiSize),
        ),
      );
    }
    final ranked = agents.entries.toList()
      ..sort((a, b) => b.value.compareTo(a.value));
    final metrics = [
      ('累计 Token 数', total),
      if (length > 1) ...[
        ('单日峰值', daily.values.reduce(math.max)),
        ('活跃天数', daily.length),
      ],
      ('Agent 数量', agents.length),
    ];
    final heading = TextStyle(
      color: t.text,
      fontSize: t.bodySize + 1,
      fontWeight: FontWeight.w600,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        LayoutBuilder(
          builder: (context, box) {
            final columns =
                box.maxWidth <
                    MediaQuery.textScalerOf(context).scale(t.uiSize) * 34
                ? 2
                : metrics.length;
            return Wrap(
              runSpacing: 22,
              children: [
                for (final (index, metric) in metrics.indexed)
                  Container(
                    width: box.maxWidth / columns,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    decoration: BoxDecoration(
                      border: index % columns == 0
                          ? null
                          : Border(left: BorderSide(color: t.border2)),
                    ),
                    child: Column(
                      children: [
                        Tooltip(
                          message: metric.$2.toString(),
                          triggerMode: TooltipTriggerMode.tap,
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Text(
                              _short(metric.$2),
                              style: TextStyle(
                                fontSize: t.bodySize + 8,
                                fontWeight: FontWeight.w600,
                                color: t.text,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(height: 5),
                        Text(
                          metric.$1,
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            color: t.muted,
                            fontSize: t.uiSize - 1,
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            );
          },
        ),
        if (length > 1) ...[
          const SizedBox(height: 36),
          Text('Token 活动', style: heading),
          const SizedBox(height: 18),
          _Activity(start: range.start, days: length, daily: daily),
        ],
        const SizedBox(height: 34),
        Text('按 Agent 统计', style: heading),
        for (final agent in ranked) ...[
          const SizedBox(height: 18),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            runSpacing: 4,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  AgentBadge(agent.key, avatar: false, size: 18),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Text(
                      agent.key,
                      style: TextStyle(color: t.text, fontSize: t.uiSize),
                    ),
                  ),
                ],
              ),
              Wrap(
                spacing: 12,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    _grouped(agent.value),
                    style: TextStyle(
                      color: t.text,
                      fontSize: t.uiSize,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                  Text(
                    _share(agent.value, total),
                    style: TextStyle(color: t.muted, fontSize: t.captionSize),
                  ),
                ],
              ),
            ],
          ),
          const SizedBox(height: 9),
          ClipRRect(
            borderRadius: BorderRadius.circular(3),
            child: LinearProgressIndicator(
              value: agent.value / total,
              color: t.accent,
              backgroundColor: t.hover,
              minHeight: 5,
            ),
          ),
        ],
      ],
    );
  }
}

class _Activity extends StatelessWidget {
  const _Activity({
    required this.start,
    required this.days,
    required this.daily,
  });

  final DateTime start;
  final int days;
  final Map<int, int> daily;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    // Keep the chart bounded even when the selected range spans years.
    final span = (days / 31).ceil();
    final bins = List.filled((days / span).ceil(), 0);
    for (final item in daily.entries) {
      bins[item.key ~/ span] += item.value;
    }
    final peak = bins.reduce(math.max);
    DateTime at(int offset) =>
        DateUtils.addDaysToDate(start, math.min(offset, days - 1));
    final caption = TextStyle(fontSize: t.captionSize, color: t.muted);
    return Column(
      children: [
        SizedBox(
          height: 108,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (final (i, count) in bins.indexed)
                Expanded(
                  child: Tooltip(
                    triggerMode: TooltipTriggerMode.tap,
                    message:
                        '${_period(at(i * span), at((i + 1) * span - 1), year: true)} · $count Token',
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 2),
                      child: Align(
                        alignment: Alignment.bottomCenter,
                        child: Container(
                          width: 42,
                          height: math.max(2, count / peak * 108),
                          decoration: BoxDecoration(
                            color: count == 0
                                ? t.border2
                                : count == peak
                                ? t.accent
                                : t.accent.withValues(alpha: .65),
                            borderRadius: BorderRadius.circular(4),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        SizedBox(
          width: double.infinity,
          child: Wrap(
            alignment: WrapAlignment.spaceBetween,
            children: [
              Text(_period(start, start), style: caption),
              if (span > 1) Text('每 $span 天', style: caption),
              Text(_period(at(days - 1), at(days - 1)), style: caption),
            ],
          ),
        ),
      ],
    );
  }
}
