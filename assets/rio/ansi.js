// SGR handling shared by scripts/ansi2html.js (static transcript) and
// term.js (live terminal). Subset: 0, 1, 22, 30-37, 90-97, 39; the rest
// is dropped. State is {bold, fg}; fg is an ANSI index 0-15 or null.
export const HTML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const esc = (s) => s.replace(/[&<>"]/g, (c) => HTML[c]);

// Applies the parameter string of ESC [ <params> m to state.
export function sgr(state, params) {
  const ps = (params || "0").split(";").map(Number);
  for (let k = 0; k < ps.length; k++) {
    const p = ps[k];
    if (p === 38 || p === 48) k += ps[k + 1] === 5 ? 2 : 4; // drop colour
    else if (p === 0) { state.bold = false; state.fg = null; }
    else if (p === 1) state.bold = true;
    else if (p === 22) state.bold = false;
    else if (p === 39) state.fg = null;
    else if (p >= 30 && p <= 37) state.fg = p - 30;
    else if (p >= 90 && p <= 97) state.fg = p - 90 + 8;
  }
}

// CSS class string for a state ("" when plain).
export const cls = (s) =>
  [s.bold && "b", s.fg !== null && `c${s.fg}`].filter(Boolean).join(" ");
