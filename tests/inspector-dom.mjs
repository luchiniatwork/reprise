// DOM recorder shared by the synchronous and native-adapter tests. Not a browser.
export function recorder() {
  let focus;
  class Element {
    children = [];
    attributes = {};
    listeners = {};
    constructor(tag) { this.tag = tag; }
    set innerHTML(_) { throw new Error('Unexpected HTML sink'); }
    set textContent(text) { this.replaceChildren(text); }
    get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    get childElementCount() { return this.children.filter(c => c instanceof Element).length; }
    append(...parts) { this.children.push(...parts); }
    replaceChildren(...parts) { this.children = parts; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, handler) { this.listeners[name] = handler; }
    focus() { focus = this; }
    all(tag) {
      return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(c => c instanceof Element ? c.all(tag) : [])];
    }
  }
  return { Element, focused: () => focus };
}
