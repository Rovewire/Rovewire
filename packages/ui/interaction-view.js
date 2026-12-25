import { el, reveal } from './dom.js';
import { hasPendingInteractions } from './state.js';

// Host-provided interaction IDs may recur across sessions and revisions.
export function interactionKey(session, item) {
  return JSON.stringify([session.key, session.sessionId, session.hostRef, session.viewId, session.epoch,
    session.mode, session.permissions?.current, item.interaction_id, item.revision]);
}

export function canRespondInteraction(session, item) {
  if (!hasPendingInteractions(session) || session.mode === 'read' || session.controls?.can_respond === false ||
      session.capabilities?.operations?.['interaction.respond']?.enabled === false) return false;
  return !item || Boolean(session.pending?.some(row =>
    row.interaction_id === item.interaction_id && row.revision === item.revision && row.kind === item.kind));
}

export function createInteractionView(callbacks) {
  const element = el('div', { class: 'interactions-stack' });
  const mounted = new Map();

  function hostOnly(item, text = '请在原应用中作答。') {
    return el('div', { class: 'interaction-card', 'data-interaction-id': item.interaction_id, text });
  }

  function renderQuestion(item, session) {
    const questions = item.questions || [];
    if (!questions.length || questions.some(q => q.is_secret)) {
      return hostOnly(item);
    }
    const key = JSON.stringify([session.key, item.interaction_id, item.revision]);
    const states = new Map();
    const submit = el('button', {
      class: 'btn-primary answer-submit', type: 'button', text: '提交回答',
      onclick: e => {
        const answers = questions.map(q => {
          const { selected, custom } = states.get(q.id);
          return { id: q.id, selected_ids: [...selected], ...(custom.trim() && { custom: custom.trim() }) };
        });
        callbacks.onRespondInteraction?.(session.key, item, { answers }, e.currentTarget);
      },
    });
    function checkReady() {
      submit.disabled = !questions.every(q => {
        const st = states.get(q.id);
        return st.selected.size || st.custom.trim();
      });
    }
    const blocks = questions.map((q, index) => {
      const st = { selected: new Set(), custom: '' };
      states.set(q.id, st);
      const options = (q.options || []).map(opt => el('label', { class: 'question-option' },
        el('input', {
          type: q.multiple ? 'checkbox' : 'radio', name: key + index, value: opt.id,
          checked: st.selected.has(opt.id),
          onchange: e => {
            if (!q.multiple) {
              st.selected.clear();
              st.custom = '';
              if (custom) custom.value = '';
            }
            if (e.target.checked) st.selected.add(opt.id);
            else st.selected.delete(opt.id);
            checkReady();
          },
        }),
        el('span', { class: 'question-option-text' },
          el('strong', { text: opt.label }),
          opt.description && el('span', { class: 'question-option-desc', text: opt.description }))));
      const custom = q.allow_custom && el('input', {
        class: 'interaction-input', type: 'text', value: st.custom, 'aria-label': '自定义回答',
        placeholder: !options.length ? '输入回答' : q.multiple ? '补充回答' : '或输入其他回答',
        oninput: e => {
          st.custom = e.target.value;
          if (!q.multiple && st.custom.trim()) {
            st.selected.clear();
            for (const option of options) option.querySelector('input').checked = false;
          }
          checkReady();
        },
      });
      const last = index === questions.length - 1;
      return el('fieldset', { class: 'question-block' },
        el('legend', {}, q.header && el('span', { class: 'question-header', text: q.header }),
          el('span', { text: q.text }),
          options.length > 0 && el('span', { class: 'question-kind', text: q.multiple ? '可多选' : '单选' })),
        q.detail && el('div', { class: 'question-detail', text: q.detail }),
        ...options,
        (custom || last) && el('div', { class: 'answer-row' }, custom, last && submit));
    });
    checkReady();
    return el('div', { class: 'interaction-card question-card', 'data-interaction-id': item.interaction_id },
      item.prompt && !questions.some(q => q.text === item.prompt) &&
        el('div', { class: 'interaction-body', text: item.prompt }), ...blocks);
  }

  function createCard(item, session) {
    const id = item.interaction_id;

    if (['approval', 'command_approval', 'file_approval', 'permissions', 'elicitation'].includes(item.kind)) {
      if (item.form?.fields?.some(field => field.is_secret)) {
        return hostOnly(item);
      }
      if (!item.prompt?.trim() && !item.form?.message?.trim() && !item.rules?.length && !item.permissions?.length) {
        return hostOnly(item, '未提供授权说明，请在原应用中确认。');
      }
      const selected = new Set();
      const fields = Object.create(null);
      const scopes = { once: '单次', turn: '当前回合', session: '当前会话', request: '当前请求' };
      const labels = { allow_once: '允许一次', allow_session: '本会话允许', decline: '拒绝', cancel: '取消' };
      const action = (text, decision, rule) => el('button', {
        class: decision === 'allow_once' ? 'btn-primary' : decision === 'cancel' ? 'btn-ghost' : 'btn-secondary',
        type: 'button', text,
        onclick: event => {
          if (item.form?.fields && decision === 'allow_once') {
            const inputs = event.currentTarget.closest('.interaction-card').querySelectorAll('input, select');
            if ([...inputs].some(input => !input.reportValidity())) return;
          }
          const answer = { decision };
          if (rule) answer.rule_id = rule.id;
          if (item.permissions && decision.startsWith('allow')) answer.grant_ids = [...selected];
          if (item.form?.fields && decision === 'allow_once') answer.fields = fields;
          callbacks.onRespondInteraction?.(session.key, item, answer, event.currentTarget);
        },
      });
      return el('div',{class:'interaction-card','data-interaction-id':id},
        Object.hasOwn(scopes, item.scope) && el('span', {
          class: 'interaction-badge', text: '请求范围 · ' + scopes[item.scope],
        }),
        el('strong', { class: 'interaction-body', text: item.form?.message || item.prompt || '等待授权' }),
        item.form?.message && item.prompt && item.prompt !== item.form.message &&
          el('div', { class: 'interaction-body', text: item.prompt }),
        item.form?.url && el('p',{text:item.form.url}),
        ...(item.permissions || []).map(g => el('label',{},
          el('input',{type:'checkbox',onchange:ev => ev.target.checked ? selected.add(g.id) : selected.delete(g.id)}),
          g.display)),
        ...(item.form?.fields || []).map(f => {
          const multiple = f.type === 'multi_enum';
          const change = ev => {
            const input = ev.target;
            if (!input.value) delete fields[f.id];
            else if (multiple) fields[f.id] = [...input.selectedOptions].map(option => option.value);
            else fields[f.id] = f.type === 'boolean' ? input.value === 'true'
              : ['number','integer'].includes(f.type) ? input.valueAsNumber : input.value;
          };
          const choices = f.type === 'boolean' ? [{id:'true',label:'是'},{id:'false',label:'否'}] : f.choices;
          return el('label', {}, f.label, multiple ? '（可多选）' : '', f.required ? ' *' : '',
            choices ? el('select', { onchange: change, required: f.required, multiple },
              !multiple && el('option', { value: '', text: '请选择' }),
              ...choices.map(o => el('option',{value:o.id,text:o.label}))) :
            el('input',{class:'interaction-input',type:f.type === 'string' ? 'text' : 'number',
              min: f.min, max: f.max, step: f.type === 'number' ? 'any' : undefined,
              required: f.required, oninput: change }));
        }),
        el('div',{class:'interaction-actions'}, ...(item.available_decisions || []).flatMap(d =>
          d === 'allow_rule' ? (item.rules || []).map(r => action('应用规则 '+r.display,d,r))
            : Object.hasOwn(labels, d) ? [action(labels[d], d)] : [])));
    }
    if (item.kind === 'question' || item.kind === 'request_user_input') {
      return renderQuestion(item, session);
    }

    const confirm = item.kind === 'confirm';
    const select = item.kind === 'select';
    const editor = item.kind === 'editor';
    if ((select && !item.choices?.length) || (!select && !confirm && !editor && item.kind !== 'input')) {
      return hostOnly(item);
    }
    const title = item.title || (confirm ? '确认操作' : select ? '请选择一项' : '请输入内容');
    // R3 value requests carry their instructions in prompt. Keep the title
    // and reason supplied by older hosts, without repeating the same text.
    const instructions = [...new Set([item.prompt, item.reason])].filter(text => text && text !== title);
    if (confirm && ![item.prompt, item.title, item.reason].some(text => text?.trim())) {
      return hostOnly(item, '未提供操作说明，请在原应用中确认。');
    }
    const field = !confirm && !select && el(editor ? 'textarea' : 'input', {
      class: 'interaction-input', 'aria-label': item.prompt || title,
      value: item.prefill || '', placeholder: item.placeholder || '请输入内容…',
      ...(editor ? { rows: 3 } : { type: 'text' }),
    });
    if (editor) field.value = item.prefill || '';
    const action = (label, className, answer, description) => el('button', {
      type: 'button', class: className,
      onclick: event => callbacks.onRespondInteraction?.(session.key, item, answer(), event.currentTarget),
    }, label, description && el('span', { class: 'question-option-desc', text: ' · ' + description }));
    const actions = confirm ? [
      action('确认', 'btn-primary', () => ({ value: true })),
      action('拒绝', 'btn-secondary is-danger-text', () => ({ value: false })),
    ] : select ? (item.choices || []).map(choice =>
      action(choice.label, 'btn-secondary', () => ({ value: choice.id }), choice.description))
      : [action('提交', 'btn-primary', () => ({ value: field.value }))];
    if (!item.available_decisions || item.available_decisions.includes('cancel')) {
      actions.push(action('取消', 'btn-ghost', () => ({ decision: 'cancel' })));
    }
    return el('div', { class: 'interaction-card', 'data-interaction-id': id },
      el('div', { class: 'interaction-head' },
        el('span', { class: 'status-dot is-warn' }),
        el('span', { class: 'interaction-title', text: title }),
        el('span', { class: 'interaction-badge', text: confirm ? '待确认' : select ? '待选择' : '待输入' })),
      ...instructions.map(text => el('div', { class: 'interaction-body', text })),
      field,
      el('div', { class: 'interaction-actions' }, ...actions));
  }

  function pendingButton(session, pending) {
    const summary = session.summary;
    const count = summary?.count;
    const claim = summary?.claimable;
    // Snapshots can retain the previous interaction.read result after a reply.
    // Compare the summary to the unanswered cards, never to that stale array.
    const kinds = summary?.kinds || session.pendingKinds || [];
    const hasWaiting = count == null
      ? claim || summary?.unclaimed || summary?.blocking || kinds.length
      : count > 0;
    if (!hasWaiting) return null;
    // Explicit-claim hosts may still advertise claimable after a successful
    // read. Only suppress that action if the cards already cover the summary.
    if (pending.size && (count == null || count <= pending.size) &&
        (!claim || [...pending.keys()].every(key => mounted.get(key)?.answerable))) {
      const visibleKinds = new Set([...pending.values()].map(item => item.kind));
      if (kinds.every(kind => visibleKinds.has(kind))) return null;
    }
    // Reading pending details can also claim a request on explicit-claim
    // hosts. Only the deliberate button click may call this endpoint.
    const ops = session.capabilities?.operations;
    const canRead = session.mode !== 'read' && ops?.['interaction.read']?.enabled !== false &&
      (claim ? ops?.['interaction.claim']?.enabled !== false : Boolean(session.controls?.can_respond));
    const label = !canRead ? '只读待答' : claim ? '接手作答' : '查看待答';
    return el('button', {
      id: 'pending-interactions-btn', class: 'btn-secondary', type: 'button', disabled: !canRead,
      text: count == null ? label : label + ' · ' + count,
      onclick: () => callbacks.onControl?.(session.key, 'pending'),
    });
  }

  // Reuse each field while the request is unchanged. Inserting a sibling or
  // retiring another card must not blur the current field or end composition.
  function update(session, store) {
    const pending = new Map();
    const requests = hasPendingInteractions(session) ? session.pending : [];
    for (const item of requests || []) {
      const key = interactionKey(session, item);
      if (!store.answeredInteractions.has(key)) pending.set(key, item);
    }
    for (const [key, record] of mounted) if (!pending.has(key)) {
      record.node.remove();
      mounted.delete(key);
    }
    let index = 0;
    const writable = canRespondInteraction(session);
    for (const [key, item] of pending) {
      const version = JSON.stringify([writable, item]);
      let record = mounted.get(key);
      const fresh = record?.version !== version;
      if (fresh) {
        record?.node.remove();
        const node = writable ? createCard(item, session) :
          hostOnly(item, '此请求需要在原应用中处理。');
        record = { version, node, answerable: Boolean(node.querySelector('button')) };
        mounted.set(key, record);
      }
      const busy = store.respondingInteractions?.has(key) === true;
      if (record.node.inert !== busy) {
        record.node.inert = busy;
        if (busy) record.node.setAttribute('aria-busy', 'true');
        else record.node.removeAttribute('aria-busy');
      }
      const previous = element.children[index++];
      if (previous !== record.node) {
        if (previous) previous.before(record.node);
        else element.append(record.node);
      }
      if (fresh) reveal(record.node, 'translateY(5px)');
    }
    element.hidden = !index;
    return pendingButton(session, pending);
  }
  return { element, update };
}
