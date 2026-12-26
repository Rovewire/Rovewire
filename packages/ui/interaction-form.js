import { el, reveal } from './dom.js';
import { optionGroup, textAnswer, typedAnswers } from './interaction-options.js';

const kinds = new Map([
  ['command_approval', '运行命令'], ['file_approval', '修改文件'], ['permissions', '请求权限'],
  ['approval', '请求确认'], ['confirm', '确认操作'], ['select', '选择一项'],
  ['editor', '编辑内容'], ['input', '填写内容'], ['elicitation', '提供信息'],
  ['question', '请回答'], ['request_user_input', '请回答'],
]);
const isText = text => typeof text === 'string' && Boolean(text.trim());
const uniqueItems = items => Array.isArray(items) && items.length &&
  new Set(items.map(item => item?.id)).size === items.length && items.every(item => isText(item?.id));
const validOptions = items => uniqueItems(items) && items.every(item => isText(item.label));
const text = body => el('div', { class: 'interaction-body', text: body });
const detail = body => el('div', { class: 'answer-detail', text: body });

function action(label, kind, onClick) {
  return el('button', { type: 'button', class: kind, text: label, onclick: event => onClick(event.currentTarget) });
}

function instructions(...lines) {
  return [...new Set(lines.filter(isText))].map((line, i) => i ? detail(line) : text(line));
}

// Some hosts project permission descriptions as JSON. Present only known
// shapes, retaining every path and the direction of a network rule. A raw
// object, or a grant we cannot fully describe, must not become a blind grant.
function describe(item, rule = false) {
  const { id, display, kind, action } = item;
  if (!isText(display)) return;
  const prefix = rule ? action === 'deny' ? '添加阻止规则' : '添加允许规则' : null;
  if (!/^\s*[\[{]/.test(display)) return { id, label: prefix || display, description: prefix && display };
  let value;
  try { value = JSON.parse(display); } catch { return; }
  const only = (object, ...keys) => object && Object.keys(object).every(key => keys.includes(key));
  if (!rule && kind === 'network' && only(value, 'enabled') && value.enabled === true) {
    return { id, label: '访问网络' };
  }
  if (!rule && kind === 'filesystem' && only(value, 'read', 'write')) {
    const lines = [];
    for (const [key, label] of [['read', '读取'], ['write', '写入']]) {
      const paths = value[key] ?? [];
      if (!Array.isArray(paths) || !paths.every(isText)) return;
      for (const path of paths) lines.push(label + ' ' + path);
    }
    if (lines.length) return { id, label: '访问文件', description: lines.join('\n') };
  }
  if (!rule) return;
  const policy = value.acceptWithExecpolicyAmendment;
  const args = policy?.execpolicy_amendment;
  if (kind === 'exec' && action === 'allow' && only(value, 'acceptWithExecpolicyAmendment') &&
      only(policy, 'execpolicy_amendment') && Array.isArray(args) && args.length && args.every(isText)) {
    return { id, label: '添加命令允许规则', description: args.map(arg => /[\s"']/.test(arg) ? JSON.stringify(arg) : arg).join(' ') };
  }
  const network = value.applyNetworkPolicyAmendment;
  const change = network?.network_policy_amendment;
  if (kind === 'network' && only(value, 'applyNetworkPolicyAmendment') && only(network, 'network_policy_amendment') &&
      only(change, 'host', 'action') && isText(change.host) && change.action === action && ['allow', 'deny'].includes(action)) {
    return { id, label: prefix, description: change.host };
  }
}

function validField(field) {
  if (!isText(field.label) || field.is_secret) return false;
  return ['enum', 'multi_enum'].includes(field.type) ? validOptions(field.choices)
    : ['string', 'number', 'integer', 'boolean'].includes(field.type) && !field.choices;
}

function questions(item, form) {
  const list = item.questions;
  if (!uniqueItems(list) || list.some(q => q.is_secret || !isText(q.text) ||
      (q.options?.length ? !validOptions(q.options) : !q.allow_custom))) return false;

  let index = 0;
  const back = action('上一题', 'btn-ghost answer-back', () => move(-1));
  const position = el('span', { class: 'answer-position' });
  const submit = form.primary('提交回答', button => {
    if (!blocks[index].answer()) return;
    if (index < list.length - 1) return move(1);
    const answers = blocks.map((block, i) => ({ id: list[i].id, ...block.answer() }));
    if (answers.every(row => row.selected_ids)) form.send({ answers }, button);
  });
  form.heading = el('span', { class: 'answer-caption' });
  const caption = q => isText(q.header) && q.header !== q.text && q.header.length <= 12;
  const blocks = list.map((q, i) => {
    const options = optionGroup({
      label: q.text, options: q.options, multiple: q.multiple, custom: q.allow_custom,
    }, ready);
    const title = text(q.text);
    title.tabIndex = -1;
    const block = el('div', { class: 'answer-question', hidden: i !== 0 },
      q.header && !caption(q) && q.header !== q.text && el('div', { class: 'answer-subject', text: q.header }),
      title, q.detail && q.detail !== q.text && detail(q.detail),
      options.element);
    return { block, title, answer: options.answer };
  });
  function ready() { submit.disabled = !blocks[index].answer(); }
  function move(direction) {
    blocks[index].block.hidden = true;
    index += direction;
    const { block, title } = blocks[index];
    block.hidden = false;
    form.content.scrollTop = 0;
    const question = list[index];
    form.title = caption(question) ? question.header : '回答问题';
    form.heading.textContent = form.title + (question.multiple && question.options?.length ? ' · 可多选' : '');
    form.preview = question.text;
    const next = index < list.length - 1;
    submit.textContent = next ? '下一题' : '提交回答';
    back.hidden = index === 0;
    position.textContent = (index + 1) + ' / ' + list.length + ' 题';
    position.setAttribute('aria-label', '第 ' + (index + 1) + ' 题，共 ' + list.length + ' 题');
    ready();
    if (direction) {
      title.focus({ preventScroll: true });
      reveal(block, 'translateX(' + (direction * 9) + 'px)', true);
    }
  }
  if (isText(item.prompt) && !list.some(q => [q.text, q.header, q.detail].includes(item.prompt))) {
    form.content.append(detail(item.prompt));
  }
  form.content.append(...blocks.map(entry => entry.block));
  if (list.length > 1) {
    form.meta.append(position);
    submit.before(back);
  }
  move(0);
  return true;
}

function approval(item, form) {
  const offered = item.available_decisions ?? [];
  const permissions = item.kind === 'permissions';
  const fields = item.form?.fields;
  if (fields && (!Array.isArray(fields) || fields.some(f => !validField(f)) || (fields.length && !uniqueItems(fields)))) return false;
  if (item.form?.mode === 'url' && !isText(item.form.url)) return false;
  if (!isText(item.prompt) && !isText(item.form?.message) && !item.permissions?.length && !item.rules?.length) return false;

  const grants = permissions && item.permissions?.length ? item.permissions.map(entry => describe(entry)) : [];
  if (grants.length && (grants.some(grant => !grant) || !uniqueItems(grants))) return false;
  const selected = grants.length ? optionGroup({ label: '允许的权限', options: grants, multiple: true }, ready) : null;
  const answers = fields && typedAnswers(fields, ready);
  const once = item.scope === 'turn' ? '本轮允许' : '允许一次';
  const choices = [];
  if (offered.includes('allow_once')) choices.push({ id: 'once', label: item.form ? '提交' : once, decision: 'allow_once' });
  if (offered.includes('allow_session')) choices.push({ id: 'session', label: '本会话允许', decision: 'allow_session' });
  if (offered.includes('allow_rule')) {
    for (const rule of item.rules ?? []) {
      const option = describe(rule, true);
      if (option) choices.push({ ...option, id: 'rule-' + rule.id, decision: 'allow_rule', rule: rule.id });
      else return false;
    }
  }
  const choose = choices.length > 1 || choices[0]?.rule;
  // A lone rule needs explicit opt-in and must remain reversible.
  const picker = choose && optionGroup({ label: '授权范围', options: choices, multiple: choices.length === 1 }, ready);
  if (picker && choices[0]?.decision === 'allow_once') picker.element.querySelector('input').checked = true;
  const button = choices.length && form.primary('', target => {
    const choice = selection();
    if (!choice || (answers && !answers.read()) || (permissions && !selected?.selected().length)) return;
    form.send({ decision: choice.decision, ...(choice.rule && { rule_id: choice.rule }),
      ...(selected && { grant_ids: selected.selected() }), ...(answers && { fields: answers.read() }) }, target);
  });
  function selection() {
    return picker ? choices.find(choice => choice.id === picker.selected()[0]) : choices[0];
  }
  function ready() {
    if (!button) return;
    const choice = selection();
    button.textContent = choice?.rule ? '应用规则' : choice?.label || '确认选择';
    button.disabled = !choice || Boolean(permissions && !selected?.selected().length) || Boolean(answers && !answers.read());
  }
  const scope = { once: '仅本次', turn: '当前回合', session: '当前会话', request: '当前请求' };
  if (Object.hasOwn(scope, item.scope) && !item.form && !picker) {
    form.meta.append(el('span', { class: 'interaction-badge', text: scope[item.scope] }));
  }
  if (item.kind === 'command_approval' && isText(item.prompt)) {
    form.content.append(el('pre', { class: 'interaction-body answer-command', text: item.prompt }));
  } else {
    form.content.append(...instructions(item.form?.message, item.prompt, item.form?.url));
  }
  if (selected) form.content.append(selected.element);
  if (answers) form.content.append(answers.element);
  if (picker) form.content.append(picker.element);
  ready();
  return Boolean(button || form.alternatives.childElementCount);
}

function valuePrompt(item, form) {
  const { kind, prompt, title, reason, choices } = item;
  if (kind === 'confirm' && ![prompt, title, reason].some(isText)) return false;
  form.content.append(...instructions(title, prompt, reason));
  if (kind === 'confirm') {
    form.alternatives.append(action('拒绝', 'btn-secondary', button => form.send({ value: false }, button)));
    form.primary('确认', button => form.send({ value: true }, button));
  } else if (kind === 'select') {
    if (!validOptions(choices)) return false;
    const list = optionGroup({ label: prompt || title || '选择一项', options: choices }, () => {
      submit.disabled = !list.selected().length;
    });
    const submit = form.primary('确认选择', button => {
      const [value] = list.selected();
      if (value != null) form.send({ value }, button);
    });
    submit.disabled = true;
    form.content.append(list.element);
  } else {
    const field = textAnswer(prompt || title || '输入内容', item.placeholder || '输入内容', () => {
      submit.disabled = !field.value.trim();
    }, { value: item.prefill || '', multiline: kind === 'editor' });
    const submit = form.primary('提交', button => {
      if (field.value.trim()) form.send({ value: field.value }, button);
    });
    submit.disabled = !field.value.trim();
    form.content.append(el('div', { class: 'answer-free' }, field));
  }
  return true;
}

export function createInteractionForm(item, send) {
  const meta = el('div', { class: 'answer-meta' });
  const alternatives = el('div', { class: 'answer-alternatives' });
  const actions = el('div', { class: 'interaction-actions' }, alternatives);
  const content = el('div', { class: 'answer-content' });
  const node = el('div', { class: 'interaction-card', role: 'group', 'aria-label': kinds.get(item.kind),
    'data-interaction-id': item.interaction_id, tabindex: '-1' }, content, actions);
  const form = {
    node, content, actions, alternatives, meta, send, title: kinds.get(item.kind),
    preview: item.form?.message || item.prompt || item.title,
    primary(label, respond) {
      const button = action(label, 'btn-primary answer-submit', respond);
      actions.append(button);
      return button;
    },
  };
  const offered = item.available_decisions ?? [];
  if (offered.includes('cancel')) alternatives.append(action('取消请求', 'btn-ghost', button => send({ decision: 'cancel' }, button)));
  if (offered.includes('decline')) alternatives.append(action('拒绝', 'btn-secondary', button => send({ decision: 'decline' }, button)));
  if (!kinds.has(item.kind) || item.is_secret) return;
  if (item.kind === 'question' || item.kind === 'request_user_input') {
    node.classList.add('question-card');
    if (!questions(item, form)) return;
  } else if (['confirm', 'select', 'input', 'editor'].includes(item.kind)) {
    if (!valuePrompt(item, form)) return;
  } else if (!approval(item, form)) return;
  return form;
}
