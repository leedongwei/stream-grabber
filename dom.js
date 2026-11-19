// Tiny DOM helpers shared by the popup and the download page.

const $ = (s) => document.querySelector(s);

// el('span', { className: 'pill', textContent: '720p' }, ...children).
// Empty children (null, undefined, false, '') are skipped, so `cond && el(...)` works.
function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k || k === 0) n.append(k);
  return n;
}
