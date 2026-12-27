import 'package:flutter_test/flutter_test.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:rovewire_ui/src/timeline/markdown.dart';

void main() {
  test('long styled runs preserve emphasis, late links and stream seams', () {
    final long = '中😀a_1' * 12000;
    final source = '**$long** [ref][ref]\n\n[ref]: https://example.org/path';
    final doc = ReadingDocument.parse(source);
    expect(doc.blocks.length, greaterThan(30));
    expect(doc.blocks.every((b) => b.text.length <= 1540), isTrue);
    final nodes = doc.blocks
        .expand((b) => b.inlineNodes!)
        .whereType<md.Element>();
    expect(
      nodes.where((e) => e.tag == 'strong').map((e) => e.textContent).join(),
      long,
    );
    expect(nodes.last.attributes['href'], 'https://example.org/path');
    final cache = MarkdownCache();
    final initial = cache.read('x', '**$long**\n\nlast');
    final next = cache.read('x', '**$long**\n\nlast line');
    expect(next.blocks.first, same(initial.blocks.first));
    expect(next.blocks.length, initial.blocks.length);
    expect(next.blocks.last.text, 'last line');
  });

  test(
    'streamed blocks equal a fresh parse after fences, corrections, and late references',
    () {
      final cache = MarkdownCache();
      const finalText =
          '# C#\n\n[说明][guide]\n\n```dart\nmain() {\n  print("complete");\n}\n```\n\n[guide]: https://example.org/docs';
      for (int i = 1; i <= finalText.length; i++) {
        final part = finalText.substring(0, i);
        final live = cache.read('m', part), all = ReadingDocument.parse(part);
        expect(
          live.blocks.map((b) => (b.kind, b.text, b.closed)),
          all.blocks.map((b) => (b.kind, b.text, b.closed)),
          reason: 'cut $i',
        );
      }
      final finished = cache.read('m', finalText);
      expect(finished.blocks.first.text, 'C#');
      expect(
        (finished.inline('[说明][guide]').single as md.Element)
            .attributes['href'],
        'https://example.org/docs',
      );
      expect(
        cache.read('m', finalText.replaceFirst('C#', 'F#')).blocks.first.text,
        'F#',
      );
    },
  );

  test(
    '4200 lines and an open fence preserve blank lines, indentation and closing threshold',
    () {
      final code = List.generate(
        4200,
        (i) => i % 9 == 0 ? '' : '  const x$i = $i; ',
      ).join('\n');
      for (final closed in [true, false]) {
        final doc = ReadingDocument.parse(
          '~~~ts\n$code${closed ? '\n~~~' : ''}',
        );
        expect(doc.blocks.length, 132);
        expect(doc.blocks.map((b) => b.text).join('\n'), code);
        expect(doc.blocks.first.source, code);
        expect(doc.blocks.last.closed, closed);
      }
    },
  );
  test(
    'pipes in code, escaped cells, short rows, overflow fallback and list boundaries',
    () {
      const table =
          r'| 任务 \| 结果 | 命令 |'
          '\n| :--- | ---: |\n| A | `ls | sort` |\n| 短 |';
      final rows = ReadingDocument.parse(table).blocks.single.rows;
      expect(rows.first, ['任务 | 结果', '命令']);
      expect(rows[1], ['A', '`ls | sort`']);
      expect(rows.last, ['短']);
      final wide = '$table\n| one | two | three |';
      expect(ReadingDocument.parse(wide).blocks.single.source, wide);
      final huge = [
        '列|' * 128,
        '---|' * 128,
        ...List.filled(100, '| 片段 |'),
      ].join('\n');
      expect(ReadingDocument.parse(huge).blocks.first.source, huge);
      expect(
        ReadingDocument.parse('ls | sort\n---\nfoo').blocks.first.kind,
        'text',
      );
    },
  );
  test(
    'file references expose only the basename and optional lines; no scheme dispatch',
    () {
      expect(
        FileReference.parse(
          'file:///home/user/src/a%20b.dart#L12-L14',
        )?.caption,
        'a b.dart:12-14',
      );
      expect(FileReference.parse(r'C:\src\a.dart:5:10')?.caption, 'a.dart:5');
      expect(FileReference.parse('charts/东岬.md#L14')?.caption, '东岬.md:14');
      expect(
        FileReference.parse('地图/东岬%20%F0%9F%8C%8A.md#L3')?.caption,
        '东岬 🌊.md:3',
      );
      expect(FileReference.parse('地图/%E6%ff.md'), isNull);
      expect(FileReference.parse('地图/错误%.md'), isNull);
      expect(FileReference.parse('地图/分区%0A.md'), isNull);
      expect(FileReference.parse('bad%3Ascheme.dart'), isNull);
      expect(FileReference.parse('x%0ahelp.dart'), isNull);
      expect(FileReference.parse('javascript:bad.js'), isNull);
      expect(httpLink('https://example.org/notes'), isTrue);
      for (final value in [
        'http:',
        'http:///x',
        'https://foo@host/a',
        'file:///tmp/a',
        'data:,text',
        'javascript:bad()',
      ]) {
        expect(httpLink(value), isFalse);
      }
    },
  );
  test(
    'cache is bounded by count and text; long CJK and emoji retain exact content',
    () {
      final cache = MarkdownCache(maxEntries: 3, maxCharacters: 32);
      for (int i = 0; i < 20; i++) {
        cache.read('$i', '测试消息 $i');
      }
      expect(cache.length, 3);
      cache.read('last', 'x' * 500);
      expect(cache.characters, lessThanOrEqualTo(32));
      final body = ('原文' * 767 + '👩‍💻。') * 24;
      final doc = ReadingDocument.parse(body);
      expect(doc.blocks.length, greaterThan(16));
      expect(doc.blocks.map((b) => b.text).join(), body);
      expect(doc.blocks.any((b) => b.text.endsWith('\u200d')), isFalse);
      expect(
        ReadingDocument.parse(
          '>' * 2000 + '正文',
        ).blocks.map((b) => b.text).join(),
        '>' * (2000 - 16) + '正文',
      );
    },
  );
}
