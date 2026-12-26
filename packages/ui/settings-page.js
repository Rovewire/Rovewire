import { el } from './dom.js';
import { chevronIcon } from './icons.js';

// Navigation and search use the rows registered by each page. Controls and
// descriptions stay mounted so status updates do not interrupt text editing.
export function createSettingsPage({ id, title, description, category, icon }) {
  const heading = el('h1', { id: 'settings-' + id + '-title', text: title, tabindex: '-1' });
  const intro = el('p', { class: 'settings-description', text: description });
  const content = el('div', { class: 'settings-content' }, heading, intro);
  const element = el('article', {
    id: 'settings-' + id, class: 'settings-scroll', 'aria-labelledby': heading.id, hidden: true,
  }, content);
  const rows = [];
  function section(name) {
    const group = el('section', { class: 'settings-group' }, el('h2', { text: name }));
    content.append(group);
    function row(key, label, note, control, keywords = '') {
      const rowId = 'setting-' + id + '-' + key;
      const titleEl = el('span', { class: 'setting-name', text: label, id: rowId + '-label' });
      const noteEl = el('span', { class: 'setting-note', text: note, id: rowId + '-note' });
      const node = el('div', {
        class: 'setting-row', id: rowId, role: 'group', 'aria-labelledby': titleEl.id,
      }, el('div', { class: 'setting-copy' }, titleEl, noteEl), control);
      const field = control.querySelector('select, input');
      if (note && field) field.setAttribute('aria-describedby', noteEl.id);
      control.classList.add('setting-control');
      group.append(node);
      // Search the visible description, including values supplied after mount.
      rows.push({ id: rowId, label, get note() { return noteEl.textContent; }, keywords, node, group, section: name });
      return node;
    }
    return { group, row };
  }
  return { id, title, category, icon, heading, intro, content, element, rows, section, available: true };
}

export function settingsButton(label, onClick, className = 'btn-secondary') {
  return el('button', { type: 'button', class: className, text: label, onclick: onClick });
}

// All choices come from the caller's allowlist. Preserve number values for
// font sizes and widths without accepting arbitrary input as a style value.
export function settingsSelect(label, choices, onChange) {
  const select = el('select', {
    'aria-label': label, onchange: () => {
      const choice = choices.find(([value]) => String(value) === select.value);
      if (choice) onChange(choice[0]);
    },
  }, ...choices.map(([value, text]) => el('option', { value, text })));
  return el('div', { class: 'setting-select' }, select, chevronIcon(14));
}

function normalize(text) { return text.normalize('NFKC').toLowerCase().trim(); }

export function searchSettings(pages, query) {
  const terms = normalize(query).split(/\s+/);
  if (!terms[0]) return [];
  const hits = [];
  for (const page of pages) {
    if (!page.available) continue;
    const title = normalize(page.title);
    const pageKeywords = normalize(page.keywords || '');
    if (terms.every(term => title.includes(term) || pageKeywords.includes(term))) hits.push({ page, rank: 0 });
    for (const row of page.rows) {
      if (row.node.hidden || row.group.hidden) continue;
      const name = normalize(row.label);
      const details = normalize([name, row.note, row.keywords, row.section].join(' '));
      if (terms.every(term => details.includes(term) || title.includes(term)) &&
          terms.some(term => details.includes(term))) {
        hits.push({ page, row, rank: terms.every(term => name.includes(term)) ? 0 : 1 });
      }
    }
  }
  return hits.sort((a, b) => a.rank - b.rank);
}
