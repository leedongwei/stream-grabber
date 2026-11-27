// Helpers for running the extension's plain browser scripts in a VM, with a stand-in DOM.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Source of an extension file, by its path from the project root.
export const source = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

// Runs the scripts in order in one context, as the page's <script> tags would.
export function runScripts(ctx, files) {
  for (const f of files) vm.runInContext(source(f), ctx, { filename: f });
}

// Values built inside the VM have its own prototypes; compare them as plain data.
export const plain = (x) => JSON.parse(JSON.stringify(x));

// Just enough DOM for el(), $() and the pages: elements are plain objects with
// children, and keep whatever the page sets on them. A <select> takes the value
// of an option appended as selected, as in the DOM.
export function fakeElement(tag = 'div') {
  return {
    tag,
    value: '',
    textContent: '',
    children: [],
    dataset: {},
    classList: { add() {}, remove() {} },
    append(...kids) {
      this.children.push(...kids);
      for (const k of kids) if (k?.selected) this.value = k.value;
    },
    appendChild(kid) {
      this.children.push(kid);
      return kid;
    },
    replaceChildren(...kids) {
      this.children = kids;
      this.value = '';
    },
    addEventListener() {},
  };
}

// Every element under `node` (itself included) that matches `pred`, depth first.
export function findAll(node, pred, out = []) {
  if (node && typeof node === 'object') {
    if (pred(node)) out.push(node);
    for (const k of node.children || []) findAll(k, pred, out);
  }
  return out;
}

// Non-empty text of every element under `node`, depth first.
export const texts = (node) => findAll(node, () => true).map((n) => n.textContent).filter((t) => typeof t === 'string' && t);

// Polls `pred` every `ms` until it holds or `tries` run out; returns its last result.
export async function waitFor(pred, { tries = 400, ms = 5 } = {}) {
  for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setTimeout(r, ms));
  return pred();
}
