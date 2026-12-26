import { el } from './dom.js';
import { checkIcon } from './icons.js';

let nextGroup = 0;

// Native radio groups keep arrow navigation and form semantics. The mark is
// drawn separately so it can follow the same ink and stroke as the toolbar.
function optionMark(group, multiple, id, label, onChange) {
  const input = el('input', {
    type: multiple ? 'checkbox' : 'radio', name: group, value: id, 'aria-label': label,
    onchange: onChange,
  });
  return { input, mark: el('span', { class: 'answer-mark' }, input, checkIcon(15)) };
}

export function textAnswer(label, placeholder, onInput, { value = '', multiline = true } = {}) {
  const input = el(multiline ? 'textarea' : 'input', {
    class: 'interaction-input', 'aria-label': label, placeholder,
    ...(multiline ? { rows: 1 } : { type: 'text' }), oninput: onInput,
  });
  input.value = value;
  return input;
}

// The typed alternative is another row of the same question. Selecting a
// suggested answer keeps the user's text for later, but excludes it from the
// payload. A custom answer can accompany other choices only in a multi-select.
export function optionGroup({ options = [], label, multiple = false, custom = false }, change) {
  const group = 'rw-option-' + ++nextGroup;
  const element = el('div', { class: 'answer-options', role: multiple ? 'group' : 'radiogroup', 'aria-label': label });
  const entries = [];
  let field, other, composing = false;
  function select(input) {
    if (!multiple && input.checked) {
      for (const entry of entries) if (entry.input !== input) entry.input.checked = false;
      if (other && input !== other) other.checked = false;
    }
    change();
  }
  for (const option of options) {
    const { input, mark } = optionMark(group, multiple, option.id, null, () => select(input));
    entries.push({ input, option });
    element.append(el('label', { class: 'answer-option' }, mark,
      el('span', { class: 'answer-option-copy' },
        el('span', { class: 'answer-option-label', text: option.label }),
        option.description && el('span', { class: 'answer-option-detail', text: option.description }))));
  }
  if (custom) {
    const prompt = !entries.length ? '输入回答' : multiple ? '补充说明' : '输入其他答案';
    // A canceled IME composition must not replace a radio selection.
    // Browsers can send the committed input before or after compositionend.
    let lastValue = '';
    function commit() {
      if (other && field.value !== lastValue) {
        lastValue = field.value;
        other.checked = Boolean(field.value.trim());
        select(other);
      } else change();
    }
    field = textAnswer(entries.length ? prompt : label, prompt, event => {
      if (!composing && !event.isComposing) commit();
    });
    field.addEventListener('compositionstart', () => {
      composing = true;
      change();
    });
    field.addEventListener('compositionend', () => {
      composing = false;
      commit();
    });
    if (entries.length) {
      const { mark, input } = optionMark(group, multiple, '', prompt, () => {
        select(input);
        if (input.checked) field.focus();
      });
      other = input;
      const toggle = el('label', { class: 'answer-toggle' }, mark);
      const row = el('div', { class: 'answer-option answer-other' }, toggle, field);
      // The whole writing lane is an editor, including the space around
      // the placeholder. Never make tapping the checkbox a prerequisite.
      row.addEventListener('click', event => {
        // Let the label forward a single native click, including its padding.
        if (toggle.contains(event.target)) return;
        if (document.activeElement !== field) field.focus();
        if (!input.checked) {
          input.checked = true;
          select(input);
        }
      });
      field.addEventListener('blur', () => {
        if (input.checked && !field.value.trim()) {
          input.checked = false;
          change();
        }
      });
      element.append(row);
    } else {
      element.className = 'answer-free';
      element.setAttribute('role', 'group');
      element.append(field);
    }
  }
  function selected() {
    return entries.filter(entry => entry.input.checked).map(entry => entry.option.id);
  }
  function answer() {
    if (composing) return;
    const text = other && !other.checked ? '' : field?.value ?? '';
    const ids = selected();
    if (!multiple && other?.checked && !text.trim()) return;
    if (ids.length || text.trim()) return { selected_ids: ids, ...(text.trim() && { custom: text }) };
  }
  return { element, selected, answer };
}

const binaryChoices = [{ id: 'true', label: '是' }, { id: 'false', label: '否' }];

function formField(field, change) {
  const { label, type, required } = field;
  const choices = type === 'boolean' ? binaryChoices : field.choices;
  const group = el(choices ? 'div' : 'label', { class: 'answer-field' });
  const heading = el('span', { class: 'answer-field-label' }, label,
    !required && el('span', { class: 'answer-hint', text: '选填' }));
  if (choices) {
    const many = type === 'multi_enum';
    const control = optionGroup({ label, options: choices, multiple: many }, () => {
      if (clear) clear.hidden = !control.selected().length;
      change();
    });
    const clear = !many && !required && el('button', {
      class: 'btn-ghost compact', text: '清除选择', type: 'button', hidden: true, onclick: () => {
        for (const input of control.element.querySelectorAll('input')) input.checked = false;
        clear.hidden = true;
        control.element.querySelector('input')?.focus({ preventScroll: true });
        change();
      },
    });
    if (clear) heading.append(clear);
    group.append(heading, control.element);
    return { element: group, read() {
      const ids = control.selected();
      if (!ids.length) return required ? null : undefined;
      if (type === 'boolean') return ids[0] === 'true';
      return many ? ids : ids[0];
    } };
  }

  const numeric = type !== 'string';
  const bounds = [field.min != null && '最小 ' + field.min, field.max != null && '最大 ' + field.max].filter(Boolean);
  const input = el('input', {
    class: 'interaction-input', type: numeric ? 'number' : 'text', required,
    min: field.min, max: field.max, step: type === 'number' ? 'any' : numeric ? 1 : undefined,
    placeholder: bounds.join('，') || (type === 'integer' ? '输入整数' : type === 'number' ? '输入数字' : '输入内容'),
    oninput: change,
  });
  group.append(heading, input);
  return { element: group, read() {
    if (input.validity?.valid === false) return null;
    if (input.value === '') return required ? null : undefined;
    if (!numeric) return input.value;
    const value = input.valueAsNumber;
    if (!Number.isFinite(value) || (type === 'integer' && !Number.isSafeInteger(value)) ||
        (field.min != null && value < field.min) || (field.max != null && value > field.max)) return null;
    return value;
  } };
}

export function typedAnswers(fields, change) {
  const rows = fields.map(field => ({ id: field.id, ...formField(field, change) }));
  return {
    element: el('div', { class: 'answer-fields' }, ...rows.map(row => row.element)),
    read() {
      const result = Object.create(null);
      for (const row of rows) {
        const value = row.read();
        if (value === null) return;
        if (value !== undefined) result[row.id] = value;
      }
      return result;
    },
  };
}
