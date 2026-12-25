// A tiny structural DOM is enough to exercise the real view renderers without
// adding a dependency. It implements the small surface the views use.
function createFakeDom() {
  const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
  function matchesCompound(node, part) {
    if (node.nodeType !== 1) return false;
    if (part.includes(':popover-open') && !node.popoverOpen) return false;
    let rest = part;
    for (const [rule, attr] of part.matchAll(/:not\(\[(hidden|disabled)\]\)/g)) {
      if (node[attr]) return false;
      rest = rest.replace(rule, '');
    }
    const tag = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tag) {
      if (node.tagName !== tag[0].toUpperCase()) return false;
      rest = rest.slice(tag[0].length);
    }
    for (const m of rest.matchAll(/([#.])([-\w]+)/g)) {
      if (m[1] === '#' && node.id !== m[2]) return false;
      if (m[1] === '.' && !node.classList.contains(m[2])) return false;
    }
    for (const m of rest.matchAll(/\[([-\w]+)(?:="([^"]*)")?\]/g)) {
      const value = node.getAttribute(m[1]);
      if (m[2] === undefined ? value === null : value !== m[2]) return false;
    }
    return true;
  }
  function matchesSelector(node, selector) {
    for (const group of selector.split(',')) {
      const parts = group.trim().split(/\s+/).filter(Boolean);
      if (!parts.length || !matchesCompound(node, parts[parts.length - 1])) continue;
      let current = node;
      let ok = true;
      for (let i = parts.length - 2; i >= 0; i--) {
        current = current.parentNode;
        while (current && current.nodeType === 1 && !matchesCompound(current, parts[i])) current = current.parentNode;
        if (!current || current.nodeType !== 1) { ok = false; break; }
      }
      if (ok) return true;
    }
    return false;
  }
  class FakeNode {
    constructor(tag, ns = null) {
      this.tagName = String(tag).toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.namespaceURI = ns;
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {
        setProperty(name, value) { this[name] = value; },
        getPropertyValue(name) { return String(this[name] ?? ''); },
        removeProperty(name) { delete this[name]; },
      };
      this.dataset = {};
      this._className = '';
      this._text = '';
      this.disabled = false;
      this.hidden = false;
      this.inert = false;
      this.value = '';
      this.placeholder = '';
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.clientWidth = 0;
      this.scrollWidth = 0;
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      this.offsetLeft = 0;
      this.offsetTop = 0;
      this.offsetParent = null;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.checked = false;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const name of names) set.add(name);
          this.className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const name of names) set.delete(name);
          this.className = [...set].join(' ');
        },
        toggle: (name, force) => {
          const on = force === undefined ? !this.classList.contains(name) : Boolean(force);
          if (on) this.classList.add(name); else this.classList.remove(name);
          return on;
        },
        contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name),
      };
    }
    get className() { return this._className; }
    set className(value) { this._className = String(value ?? ''); }
    get id() { return this.attributes.get('id') || ''; }
    set id(value) { this.attributes.set('id', String(value)); }
    get textContent() {
      if (!this.children.length) return this._text;
      return this._text + this.children.map((child) => child.textContent).join('');
    }
    set textContent(value) { this._text = String(value ?? ''); this.children = []; }
    get elements() { return this.querySelectorAll('input,select,textarea,button'); }
    get isConnected() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return node === doc.body;
    }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get childNodes() { return this.children; }
    isEqualNode(node) {
      return node.nodeType === this.nodeType && node.tagName === this.tagName &&
        node.className === this.className && node.textContent === this.textContent &&
        node.attributes.size === this.attributes.size &&
        [...this.attributes].every(([key, value]) => node.getAttribute(key) === value) &&
        this.children.length === node.children.length &&
        this.children.every((child, i) => child.isEqualNode(node.children[i]));
    }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children.find((child) => child.nodeType === 1) || null; }
    get childElementCount() { return this.children.filter(child => child.nodeType === 1).length; }
    get previousElementSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.children;
      for (let i = siblings.indexOf(this) - 1; i >= 0; i--) if (siblings[i].nodeType === 1) return siblings[i];
      return null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.children;
      for (let i = siblings.indexOf(this) + 1; i < siblings.length; i++) if (siblings[i].nodeType === 1) return siblings[i];
      return null;
    }
    append(...nodes) {
      for (const raw of nodes) {
        if (raw === undefined || raw === null || raw === false) continue;
        const node = typeof raw === 'string' ? doc.createTextNode(raw) : raw;
        if (node.nodeType === 11) {
          for (const child of [...node.children]) this.append(child);
          continue;
        }
        if (node.parentNode) {
          const index = node.parentNode.children.indexOf(node);
          if (index >= 0) node.parentNode.children.splice(index, 1);
        }
        node.parentNode = this;
        this.children.push(node);
      }
    }
    appendChild(node) { this.append(node); return node; }
    prepend(...nodes) {
      const current = this.children.filter(child => !nodes.includes(child));
      this.replaceChildren(...nodes, ...current);
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    before(...nodes) {
      const parent = this.parentNode;
      if (!parent) return;
      const list = nodes.filter(n => n !== null && n !== undefined && n !== false && n !== '').map(n => typeof n === 'string' ? doc.createTextNode(n) : n);
      for (const node of list) {
        if (node.parentNode) { const i = node.parentNode.children.indexOf(node); if (i >= 0) node.parentNode.children.splice(i, 1); }
      }
      const index = parent.children.indexOf(this);
      for (const node of list) node.parentNode = parent;
      parent.children.splice(index, 0, ...list);
    }
    after(...nodes) {
      const parent = this.parentNode;
      if (!parent) return;
      const list = nodes.filter(n => n !== null && n !== undefined && n !== false && n !== '').map(n => typeof n === 'string' ? doc.createTextNode(n) : n);
      for (const node of list) {
        if (node.parentNode) { const i = node.parentNode.children.indexOf(node); if (i >= 0) node.parentNode.children.splice(i, 1); }
      }
      const index = parent.children.indexOf(this);
      for (const node of list) node.parentNode = parent;
      parent.children.splice(index + 1, 0, ...list);
    }
    replaceWith(...nodes) { this.before(...nodes); this.remove(); }
    remove() {
      if (!this.parentNode) return;
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    }
    contains(node) {
      let current = node;
      while (current) { if (current === this) return true; current = current.parentNode; }
      return false;
    }
    setAttribute(name, value) {
      const text = String(value);
      this.attributes.set(name, text);
      if (name.startsWith('data-')) this.dataset[dataKey(name)] = text;
      if (name === 'class') this.className = text;
      if (name === 'value') this.value = text;
      if (name === 'placeholder') this.placeholder = text;
      if (['disabled', 'hidden', 'inert'].includes(name)) this[name] = true;
    }
    getAttribute(name) {
      if (name.startsWith('data-')) return this.dataset[dataKey(name)] ?? null;
      return this.attributes.get(name) ?? null;
    }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (['disabled', 'hidden', 'inert'].includes(name)) this[name] = false;
      if (name.startsWith('data-')) delete this.dataset[dataKey(name)];
    }
    toggleAttribute(name, force = !this.attributes.has(name)) {
      if (force) this.setAttribute(name, '');
      else this.removeAttribute(name);
      return Boolean(force);
    }
    addEventListener(type, listener, options = {}) {
      if (options.signal?.aborted) return;
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
      options.signal?.addEventListener('abort', () => this.removeEventListener(type, listener), { once: true });
    }
    removeEventListener(type, listener) {
      const previous = this.listeners.get(type);
      if (previous) this.listeners.set(type, previous.filter(fn => fn !== listener));
    }
    dispatchEvent(event) {
      const evt = event || {};
      evt.target = evt.target || this;
      evt.currentTarget = this;
      evt.preventDefault = evt.preventDefault || (() => {});
      evt.stopPropagation = evt.stopPropagation || (() => {});
      for (const listener of this.listeners.get(evt.type) || []) listener(evt);
      return true;
    }
    click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }); }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    select() { this.setSelectionRange(0, this.value.length); }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    scrollIntoView() {}
    showPopover() {
      if (this.popoverOpen) return;
      this.dispatchEvent({ type: 'beforetoggle', oldState: 'closed', newState: 'open' });
      this.popoverOpen = true;
    }
    hidePopover() {
      if (!this.popoverOpen) return;
      this.dispatchEvent({ type: 'beforetoggle', oldState: 'open', newState: 'closed' });
      this.popoverOpen = false;
    }
    scrollTo(options) { if (options && typeof options.top === 'number') this.scrollTop = options.top; }
    getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
    getAnimations() { return []; }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
      let node = this;
      while (node) {
        if (node.nodeType === 1 && matchesSelector(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      if (selector.startsWith(':scope > ')) {
        return this.children.filter(child => matchesSelector(child, selector.slice(':scope > '.length)));
      }
      const found = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.nodeType !== 1) continue;
          if (matchesSelector(child, selector)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }
  const doc = {
    listeners: new Map(),
    addEventListener: FakeNode.prototype.addEventListener,
    removeEventListener: FakeNode.prototype.removeEventListener,
    dispatchEvent: FakeNode.prototype.dispatchEvent,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag, ns),
    createDocumentFragment: () => Object.assign(new FakeNode('#document-fragment'), { nodeType: 11 }),
    createTextNode: (text) => ({
      nodeType: 3, textContent: String(text), parentNode: null,
      isEqualNode(node) { return node.nodeType === 3 && this.textContent === node.textContent; },
      before: FakeNode.prototype.before,
      replaceWith: FakeNode.prototype.replaceWith,
      remove: FakeNode.prototype.remove,
      appendData(extra) { this.textContent += extra; },
      deleteData(start, length) { this.textContent = this.textContent.slice(0, start) + this.textContent.slice(start + length); },
    }),
    body: new FakeNode('body'),
    getElementById(id) { return this.body.querySelector('#' + id); },
    activeElement: null,
  };
  const root = doc.createElement('div');
  doc.body.append(root);
  return { doc, root };
}

export function useFakeDom(t) {
  const previous = {
    document: globalThis.document, window: globalThis.window, matchMedia: globalThis.matchMedia,
    getComputedStyle: globalThis.getComputedStyle, ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver, MutationObserver: globalThis.MutationObserver,
    innerWidth: globalThis.innerWidth, innerHeight: globalThis.innerHeight,
  };
  const { doc, root } = createFakeDom();
  const media = () => ({ matches: true, addEventListener() {} });
  globalThis.document = doc;
  globalThis.window = { matchMedia: media, addEventListener() {}, removeEventListener() {} };
  globalThis.innerWidth = 1120;
  globalThis.innerHeight = 800;
  globalThis.matchMedia = media;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.IntersectionObserver = class {
    targets = new Set();
    observe(element) { this.targets.add(element); }
    unobserve(element) { this.targets.delete(element); }
    disconnect() { this.targets.clear(); }
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { root, doc };
}
