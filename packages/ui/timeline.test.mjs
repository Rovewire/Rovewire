import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTimelineSegments, findTimelineEvent, historyPages } from './timeline-model.js';

test('event navigation targets a loaded page, a specific tool or the latest change summary', () => {
  const rows = [];
  for (let i = 0; i < 50; i++) {
    rows.push({ kind: 'user', cursor: String(i * 3 + 1), text: '工作区 ' + i });
    rows.push({ kind: 'assistant', cursor: String(i * 3 + 2), text: '回复 ' + i, reasoning: '检查 ' + i });
    rows.push({ kind: 'tool', cursor: String(i * 3 + 3), callId: 'call-[' + i + ']', name: 'read' });
  }
  rows.push({ kind: 'event', cursor: '151', eventKey: 'workspace.changes', value: { seq: 'turn-1' } });
  rows.push({ kind: 'event', cursor: '152', eventKey: 'workspace.changes', value: { seq: 'turn-1' } });
  const { segments } = buildTimelineSegments(rows);
  const page = historyPages(segments)[1];
  const hit = findTimelineEvent(segments, { callId: 'call-[17]' });
  assert.ok(hit.index >= page.start && hit.index < page.end);
  assert.equal(hit.step.name, 'read');
  assert.equal(findTimelineEvent(segments, { cursor: '54' }).step, hit.step);
  assert.equal(findTimelineEvent(segments, { cursor: '53' }).segment.text, '回复 17');
  assert.equal(findTimelineEvent(segments, { seq: 'turn-1' }).segment.cursor, '152');
  assert.equal(findTimelineEvent(segments, { callId: 'missing', cursor: '53' }), null);
  assert.equal(findTimelineEvent(segments, {}), null);
});

test('collapsed tool and event details defer serialization and respect restricted input and output', () => {
  let formatted = 0;
  const args = { command: 'pwd', toJSON() { formatted++; return { command: this.command }; } };
  const { segments } = buildTimelineSegments([
    { kind: 'tool', callId: 'first', name: 'sh', arguments: args },
    { kind: 'event', cursor: '2', eventKey: 'command', value: args },
    { kind: 'tool', callId: 'second', name: 'read', arguments: args, output: 'restricted output',
      availability: 'restricted', argumentsState: 'restricted' },
  ]);
  const [tool, event, restricted] = segments[0].steps;
  assert.equal(segments[0].autoCollapsed, true);
  assert.equal(tool.summary, 'sh · pwd');
  assert.equal(restricted.hasDetail, false);
  assert.equal(restricted.argsFormatted, '');
  assert.equal(restricted.output, '');
  assert.doesNotMatch(restricted.summary, /pwd/);
  assert.equal(formatted, 0);
  assert.match(tool.argsFormatted, /pwd/);
  assert.match(tool.argsFormatted, /pwd/);
  assert.equal(formatted, 1);
  assert.match(event.detail, /pwd/);
  assert.equal(formatted, 2);
});
