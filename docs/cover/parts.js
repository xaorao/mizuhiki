// Brand art for the covers, drawn exactly as the app draws it: Musubi from packages/ui/src/Musubi.tsx, the knot from
// packages/ui/src/Knot.tsx and the envelope from apps/web/src/landing/Landing.tsx. Each [data-part] element is filled in.
// Musubi is drawn without its ground shadow: next to the sticker edge it reads as a grey smudge on a flat cover.
(() => {
  const INK = "#2b2340";
  let n = 0;

  const faces = {
    normal: `
      <ellipse cx="80" cy="117" rx="8.5" ry="10.5" fill="${INK}"/>
      <ellipse cx="140" cy="117" rx="8.5" ry="10.5" fill="${INK}"/>
      <circle cx="83" cy="112.5" r="3.2" fill="#fff"/>
      <circle cx="143" cy="112.5" r="3.2" fill="#fff"/>
      <circle cx="77.5" cy="121" r="1.4" fill="#fff" opacity=".8"/>
      <circle cx="137.5" cy="121" r="1.4" fill="#fff" opacity=".8"/>
      <path d="M100 136 Q105 142 110 136 Q115 142 120 136" fill="none" stroke="${INK}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`,
    wink: `
      <ellipse cx="80" cy="117" rx="8.5" ry="10.5" fill="${INK}"/>
      <circle cx="83" cy="112.5" r="3.2" fill="#fff"/>
      <path d="M130 119 Q140 109 150 119" fill="none" stroke="${INK}" stroke-width="5.5" stroke-linecap="round"/>
      <path d="M98 134 Q110 148 122 134" fill="none" stroke="${INK}" stroke-width="4.5" stroke-linecap="round"/>`,
    happy: `
      <path d="M70 121 Q80 107 90 121 M130 121 Q140 107 150 121" fill="none" stroke="${INK}" stroke-width="5.5" stroke-linecap="round"/>
      <path d="M95 133 Q110 156 125 133Z" fill="#e2483d" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
      <path d="M102 144 Q110 150 118 144" fill="#ff9aa9"/>`,
  };

  function musubi(face) {
    const id = `m${++n}`;
    return `
    <svg viewBox="0 0 220 214" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <radialGradient id="mb${id}" cx=".38" cy=".3" r=".85"><stop offset="0" stop-color="#ffffff"/><stop offset=".6" stop-color="#fff8f1"/><stop offset="1" stop-color="#f6e4d6"/></radialGradient>
        <radialGradient id="mk${id}" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#ff9fb2" stop-opacity=".95"/><stop offset="1" stop-color="#ff9fb2" stop-opacity="0"/></radialGradient>
        <linearGradient id="mr${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff7466"/><stop offset="1" stop-color="#c8342b"/></linearGradient>
        <radialGradient id="mg${id}" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#fff2b8"/><stop offset=".6" stop-color="#f6c94a"/><stop offset="1" stop-color="#c48f14"/></radialGradient>
      </defs>
      <ellipse cx="72" cy="182" rx="17" ry="9" fill="url(#mb${id})" stroke="${INK}" stroke-width="4.5"/>
      <ellipse cx="148" cy="182" rx="17" ry="9" fill="url(#mb${id})" stroke="${INK}" stroke-width="4.5"/>
      <path d="M20 132 C20 80 60 54 110 54 C160 54 200 80 200 132 C200 171 164 190 110 190 C56 190 20 171 20 132Z" fill="url(#mb${id})" stroke="${INK}" stroke-width="5"/>
      <ellipse cx="72" cy="86" rx="22" ry="11" fill="#fff" opacity=".9" transform="rotate(-24 72 86)"/>
      <circle cx="98" cy="74" r="4" fill="#fff" opacity=".9"/>
      <ellipse cx="62" cy="138" rx="18" ry="11" fill="url(#mk${id})"/>
      <ellipse cx="158" cy="138" rx="18" ry="11" fill="url(#mk${id})"/>
      <g>${faces[face] ?? faces.normal}</g>
      <g transform="translate(110 56)">
        <path d="M-3 4 C-10 18 -16 26 -20 36" stroke="#c8342b" stroke-width="7" stroke-linecap="round" fill="none"/>
        <path d="M3 4 C10 18 16 26 20 36" stroke="#c8342b" stroke-width="7" stroke-linecap="round" fill="none"/>
        <path d="M0 0 C-20 -32 -60 -26 -52 0 C-46 18 -14 10 0 0Z" fill="url(#mr${id})" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
        <path d="M0 0 C20 -32 60 -26 52 0 C46 18 14 10 0 0Z" fill="url(#mr${id})" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
        <path d="M-36 -10 C-28 -18 -14 -14 -6 -5" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" opacity=".85"/>
        <path d="M36 -10 C28 -18 14 -14 6 -5" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" opacity=".85"/>
        <circle r="11" fill="url(#mg${id})" stroke="${INK}" stroke-width="4"/>
        <circle cx="-3" cy="-4" r="3" fill="#fff" opacity=".8"/>
      </g>
    </svg>`;
  }

  function knot(color = "#e2483d", hub = INK) {
    const petal = "M6 0 C18.6 -44.8 85.8 -36.4 90 0 C85.8 36.4 18.6 44.8 6 0Z";
    const petals = [-90, -18, 54, 126, 198]
      .map((a) => `<path d="${petal}" transform="translate(100 100) rotate(${a})"/>`)
      .join("");
    return `
    <svg viewBox="6 6 188 188" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="overflow:visible">
      <g fill="none" stroke="${color}" stroke-width="10" stroke-linejoin="round">${petals}</g>
      <circle cx="100" cy="100" r="16" fill="${hub}"/>
    </svg>`;
  }

  function envelope() {
    const id = `e${++n}`;
    return `
    <svg viewBox="0 0 240 170" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="ep${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fffaf3"/><stop offset="1" stop-color="#eadfcf"/></linearGradient>
        <radialGradient id="ew${id}" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#ff6a45"/><stop offset=".6" stop-color="#c62d0d"/><stop offset="1" stop-color="#7d1804"/></radialGradient>
      </defs>
      <rect x="4" y="10" width="232" height="152" rx="14" fill="url(#ep${id})"/>
      <path d="M4 24 120 104 236 24" fill="none" stroke="#d8cbb7" stroke-width="3"/>
      <path d="M4 24 C4 16 10 10 18 10 H222 C230 10 236 16 236 24 L120 104Z" fill="#f6eee2"/>
      <circle cx="120" cy="100" r="34" fill="url(#ew${id})"/>
      <circle cx="120" cy="100" r="25" fill="none" stroke="#ff9a7a" stroke-opacity=".55" stroke-width="2"/>
      <text x="120" y="111" text-anchor="middle" font-size="30" font-weight="700" fill="#ffe3d6" font-family="Round, sans-serif">封</text>
    </svg>`;
  }

  const draw = { musubi, knot, envelope };
  for (const el of document.querySelectorAll("[data-part]")) {
    const [name, arg] = el.dataset.part.split(":");
    el.innerHTML = draw[name](arg);
  }
})();
