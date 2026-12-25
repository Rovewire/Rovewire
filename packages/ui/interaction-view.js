import { el, reveal } from './dom.js';

// Host-provided interaction IDs may recur across sessions and revisions.
export function interactionKey(session, item) {
  return JSON.stringify([session.key, session.sessionId, session.hostRef, session.viewId, session.epoch,
    session.mode, session.permissions?.current, item.interaction_id, item.revision]);
}

export function createInteractionView(callbacks) {
  const element = el('div', { class: 'interactions-stack' });
  const mounted = new Map();

  function renderQuestion(item, session) {
    const questions = item.questions || [];
    if (!questions.length || questions.some(q => q.is_secret)) {
      return el('p', { text: '请在原应用中作答。' });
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
    return el('div', { class: 'interaction-card question-card', 'data-interaction-id': item.interaction_id }, ...blocks);
  }

  function createCard(item, session) {
    const id = item.interaction_id;

    if (['approval', 'command_approval', 'file_approval', 'permissions', 'elicitation'].includes(item.kind)) {
      if (item.form?.fields?.some(field => field.is_secret)) {
        return el('p', { text: '请在原应用中作答。' });
      }
      const selected = new Set();
      const fields = Object.create(null);
      const labels = { allow_once: '允许一次', allow_session: '本会话允许', decline: '拒绝', cancel: '取消' };
      const action = (text, decision, rule) => el('button', {
        class: decision === 'allow_once' ? 'btn-primary' : decision === 'cancel' ? 'btn-ghost' : 'btn-secondary',
        type: 'button', text,
        onclick: event => {
          if (item.form?.fields && decision === 'allow_once') {
            const invalid = event.currentTarget.closest('.interaction-card').querySelector(':invalid');
            if (invalid) {
              invalid.reportValidity();
              return;
            }
          }
          const answer = { decision };
          if (rule) answer.rule_id = rule.id;
          if (item.permissions && decision.startsWith('allow')) answer.grant_ids = [...selected];
          if (item.form?.fields && decision === 'allow_once') answer.fields = fields;
          callbacks.onRespondInteraction?.(session.key, item, answer, event.currentTarget);
        },
      });
      return el('div',{class:'interaction-card','data-interaction-id':id},
        el('strong',{text:item.form?.message || item.prompt || '等待授权'}),
        item.form?.url && el('p',{text:item.form.url}),
        ...(item.permissions || []).map(g => el('label',{},
          el('input',{type:'checkbox',onchange:ev => ev.target.checked ? selected.add(g.id) : selected.delete(g.id)}),
          g.display)),
        ...(item.form?.fields || []).map(f => {
          const change = ev => {
            const input = ev.target;
            if (!input.value) delete fields[f.id];
            else fields[f.id] = f.type === 'boolean' ? input.value === 'true'
              : ['number','integer'].includes(f.type) ? input.valueAsNumber : input.value;
          };
          const choices = f.type === 'boolean' ? [{id:'true',label:'是'},{id:'false',label:'否'}] : f.choices;
          return el('label',{}, f.label, f.required ? ' *' : '',
            choices ? el('select',{onchange:change, required: f.required},el('option',{value:'',text:'请选择'}),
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

    if (item.kind === 'confirm') {
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el(
          'div',
          { class: 'interaction-head' },
          el('span', { class: 'status-dot is-warn' }),
          el('span', { class: 'interaction-title', text: item.title || '确认操作' }),
          el('span', { class: 'interaction-badge', text: '待确认' })
        ),
        item.reason ? el('div', { class: 'interaction-body', text: item.reason }) : null,
        el(
          'div',
          { class: 'interaction-actions' },
          el('button', {
            class: 'btn-primary',
            type: 'button',
            text: '确认',
            onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: true }, e.currentTarget),
          }),
          el('button', {
            class: 'btn-secondary is-danger-text',
            type: 'button',
            text: '拒绝',
            onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: false }, e.currentTarget),
          }),
          el('button', {
            class: 'btn-ghost',
            type: 'button',
            text: '取消',
            onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { decision: 'cancel' }, e.currentTarget),
          })
        )
      );
    }

    if (item.kind === 'select') {
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el(
          'div',
          { class: 'interaction-head' },
          el('span', { class: 'status-dot is-warn' }),
          el('span', { class: 'interaction-title', text: item.title || '请选择一项' }),
          el('span', { class: 'interaction-badge', text: '待选择' })
        ),
        item.reason ? el('div', { class: 'interaction-body', text: item.reason }) : null,
        el(
          'div',
          { class: 'interaction-actions' },
          ...(item.choices || []).map((c) =>
            el('button', {
              class: 'btn-secondary',
              type: 'button',
              text: c.label,
              onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: c.id }, e.currentTarget),
            })
          ),
          el('button', {
            class: 'btn-ghost',
            type: 'button',
            text: '取消',
            onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { decision: 'cancel' }, e.currentTarget),
          })
        )
      );
    }

    const field = el(item.kind === 'editor' ? 'textarea' : 'input', {
      class: 'interaction-input',
      'aria-label': item.title || '请输入内容',
      value: item.prefill || '',
      placeholder: item.placeholder || '请输入内容…',
      ...(item.kind === 'editor' ? { rows: 3 } : { type: 'text' }),
    });
    if (item.kind === 'editor') field.value = item.prefill || '';
    return el(
      'div',
      { class: 'interaction-card', 'data-interaction-id': id },
      el(
        'div',
        { class: 'interaction-head' },
        el('span', { class: 'status-dot is-warn' }),
        el('span', { class: 'interaction-title', text: item.title || '请输入内容' }),
        el('span', { class: 'interaction-badge', text: '待输入' })
      ),
      item.reason ? el('div', { class: 'interaction-body', text: item.reason }) : null,
      field,
      el(
        'div',
        { class: 'interaction-actions' },
        el('button', {
          class: 'btn-primary',
          type: 'button',
          text: '提交',
          onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: field.value }, e.currentTarget),
        }),
        el('button', {
          class: 'btn-ghost',
          type: 'button',
          text: '取消',
          onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { decision: 'cancel' }, e.currentTarget),
        })
      )
    );
  }

  // Reuse each field while the request is unchanged. Inserting a sibling or
  // retiring another card must not blur the current field or end composition.
  function update(session, store) {
    const pending = new Map();
    for (const item of session.pending || []) {
      const key = interactionKey(session, item);
      if (!store.answeredInteractions.has(key)) pending.set(key, item);
    }
    for (const [key, record] of mounted) if (!pending.has(key)) {
      record.node.remove();
      mounted.delete(key);
    }
    let index = 0;
    const writable = session.mode !== 'read' && session.controls?.can_respond !== false;
    for (const [key, item] of pending) {
      const version = JSON.stringify([writable, item]);
      let record = mounted.get(key);
      const fresh = record?.version !== version;
      if (fresh) {
        record?.node.remove();
        const node = writable ? createCard(item, session) :
          el('div', { class: 'interaction-card', text: '此请求需要在原应用中处理。' });
        record = { version, node };
        mounted.set(key, record);
      }
      const previous = element.children[index++];
      if (previous !== record.node) {
        if (previous) previous.before(record.node);
        else element.append(record.node);
      }
      if (fresh) reveal(record.node, 'translateY(5px)');
    }
    element.hidden = !index;
  }
  return { element, update };
}
