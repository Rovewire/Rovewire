import { appendFileSync } from 'node:fs';

function record(entry) {
  const file = process.env.ROVEWIRE_PI_LOG;
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify({ at: Date.now(), ...entry }) + '\n');
  } catch {
    // Ignore local log write failure so command execution still finishes.
  }
}

export default function (pi) {
  pi.registerCommand('rw-echo', {
    description: '回显参数到本地 Pi 日志并通知（本机显式加载的扩展命令）',
    handler: async (args, ctx) => {
      const text = typeof args === 'string' ? args : '';
      record({ command: 'rw-echo', args: text });
      ctx.ui.notify('rw-echo 收到参数: ' + (text || '(空)'), 'info');
    },
  });

  pi.registerCommand('rw-ask', {
    description: '触发 Pi 原生 confirm 与 select 交互（本机显式加载的扩展命令）',
    handler: async (args, ctx) => {
      const topic = typeof args === 'string' && args.trim() ? args.trim() : '阶段2验收确认';
      const confirmed = await ctx.ui.confirm('Rovewire 确认', '是否继续：' + topic + '？', { timeout: 55000 });
      const choice = await ctx.ui.select('选择验收处理方式', ['继续执行', '仅记录状态', '稍后处理'], { timeout: 55000 });
      record({ command: 'rw-ask', args: topic, confirmed, choice });
      ctx.ui.notify('rw-ask 完成: confirm=' + String(confirmed) + ', select=' + String(choice), 'info');
    },
  });

  pi.registerCommand('rw-input', {
    description: '触发 Pi 原生文本输入交互（本机显式加载的扩展命令）',
    handler: async (args, ctx) => {
      const prompt = typeof args === 'string' && args.trim() ? args.trim() : '请输入验收备注';
      const value = await ctx.ui.input(prompt, '例如：Pi 原生输入已收到', { timeout: 55000 });
      record({ command: 'rw-input', args: prompt, value });
      ctx.ui.notify('rw-input 收到: ' + String(value ?? '(已取消)'), 'info');
    },
  });
}
