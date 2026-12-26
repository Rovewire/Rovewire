import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamingMarkdown, parseMarkdownBlocks, renderMarkdown } from './markdown.js';
import { useFakeDom } from './test-dom.mjs';

test('a Markdown table requires a matching delimiter row and a real column boundary', t => {
  const { root } = useFakeDom(t);
  const pipeline = "curl URL | jq -r '.name' | sort";
  for (const divider of ['---', '|---|---|---|']) {
    const source = ['说明', 'Linux | Windows', divider, pipeline].join('\n');
    const blocks = parseMarkdownBlocks(source);
    assert.equal(blocks.some(b => b.type === 'table'), false);
    assert.match(blocks[0].text, /Linux \| Windows/);
    root.replaceChildren(renderMarkdown(source));
    assert.ok(root.textContent.includes(pipeline));
  }
  assert.equal(parseMarkdownBlocks('A \\| B\n---')[0].type, 'paragraph');
  assert.equal(parseMarkdownBlocks('`ls | sort`\n---')[0].type, 'paragraph');
});

test('Markdown tables keep escaped separators, inline shell pipes and short rows', t => {
  const { root } = useFakeDom(t);
  root.append(renderMarkdown([
    '| 任务 \\| 结果 | 命令 |',
    '| :--- | ---: |',
    '| A \\| B | `ls | sort` |',
    '| 管道 | ls \\| sort |',
    '| 片段 | `grep "a\\|b"` |',
    '| 只有标题 |',
  ].join('\n')));
  assert.deepEqual(root.querySelectorAll('th').map(n => n.textContent), ['任务 | 结果', '命令']);
  assert.deepEqual(root.querySelectorAll('td').map(n => n.textContent),
    ['A | B', 'ls | sort', '管道', 'ls | sort', '片段', 'grep "a\\|b"', '只有标题', '']);
  assert.equal(root.querySelectorAll('code').length, 2);
  root.replaceChildren(renderMarkdown('| 命令 |\n|---|\n| echo \\|'));
  assert.equal(root.querySelector('td').textContent, 'echo |');
});

test('streaming a wider Markdown table row preserves every command and neighboring block', t => {
  const { root } = useFakeDom(t);
  const stream = createStreamingMarkdown(root);
  const intro = '# 命令\n\n';
  let table = '名称 | 命令\n--- | ---\n检查 | pwd';
  stream(intro + '名称 | 命令\n---|');
  assert.equal(root.querySelector('table'), null);
  stream(intro + table);
  const header = root.firstElementChild;
  const first = root.querySelector('tbody tr');
  assert.ok(first);
  table += '\n整理 | ls |';
  stream(intro + table);
  assert.equal(root.querySelector('tbody tr'), first);
  table += ' sort';
  stream(intro + table);
  assert.equal(root.querySelector('pre').textContent, table);
  table += '\n归纳 | wc -l';
  stream(intro + table + '\n\n已完成');
  assert.equal(root.firstElementChild, header);
  assert.equal(root.querySelector('table'), null);
  assert.equal(root.querySelector('pre').textContent, table);
  assert.equal(root.querySelector('.md-p').textContent, '已完成');
});

test('oversized Markdown tables keep the exact source without creating thousands of empty cells', t => {
  const { root } = useFakeDom(t);
  const source = ['列|'.repeat(128), '---|'.repeat(128), ...Array(100).fill('| 短行 |')].join('\n');
  root.append(renderMarkdown(source));
  assert.equal(root.querySelector('table'), null);
  assert.equal(root.querySelectorAll('td').length, 0);
  assert.equal(root.querySelector('pre').textContent, source);
});
