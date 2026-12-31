// Only local, fixed geometry is allowed in the SVG markup returned to renderers.
const shield = '<path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6Z"/>';
const shapes = {
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  checks: '<path d="m2 12 5 5L18 6m-7 10 2 2 9-10"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  quote: '<path d="M4 12h6V5H4v7c0 4 1 6 5 7M14 12h6V5h-6v7c0 4 1 6 5 7"/>',
  share: '<path d="M12 15V3m-4 4 4-4 4 4M5 11H4v9h16v-9h-1"/>',
  pin: '<path d="M6 3h12v3l-2 1v5l3 3v2H5v-2l3-3V7L6 6Zm6 14v5"/>',
  archive: '<rect x="2" y="4" width="20" height="5" rx="1.5"/><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M9 13h6"/>',
  restore: '<path d="M8 4 3 9l5 5M4 9h10a6 6 0 0 1 0 12h-4"/>',
  trash: '<path d="M3 7h18M9 7V4h6v3M5 7l1 13h12l1-13M10 11v6m4-6v6"/>',
  folder: '<path d="M2 6a2 2 0 0 1 2-2h6l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"/>',
  'chevron-right': '<path d="m9 5 7 7-7 7"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.3"/>',
  shield: shield + '<path d="M12 8v4m0 3h.01"/>',
  proxy: shield + '<path d="m8 12 3 3 5-6"/>',
  direct: shield + '<path d="m9 9 6 6m0-6-6 6"/>',
  layers: '<path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/>',
  promote: '<path d="M5 4h14M12 21V9m-5 5 5-5 5 5"/>',
  read: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h8"/>',
  search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m21 21-5-5"/>',
  exec: '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  desktop: '<rect x="2" y="3" width="20" height="14" rx="3"/><path d="M12 17v4m-5 0h10"/>',
  browser: '<circle cx="12" cy="12" r="10"/><ellipse cx="12" cy="12" rx="4" ry="10"/><path d="M2 12h20"/>',
  workflow: '<rect x="3" y="3" width="8" height="7" rx="2"/><path d="M7 10v4a3 3 0 0 0 3 3h3"/><rect x="13" y="13.5" width="8" height="7" rx="2"/>',
  collab: '<circle cx="6" cy="5" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="19" r="3"/><path d="M6 8v8m12-7q0 5-12 5"/>',
  thought: '<path d="M9 18c0-4-4-4-4-9a7 7 0 1 1 14 0c0 5-4 5-4 9zM10 22h4"/>',
  mcp: '<path d="M5 6h14M5 12h14M5 18h9"/>',
  available: '<path d="M12 4v12m-4-4 4 4 4-4M5 20h14"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v5h14v-5"/>',
  error: '<path d="M12 7v6m0 4h.01"/><circle cx="12" cy="12" r="9"/>',
  spark: '<path d="M9 3.5 10.9 9 16.5 11l-5.6 2L9 18.5 7.1 13 2 11l5.1-2L9 3.5ZM18.5 4v5M16 6.5h5M18.5 15v6M15.5 18h6"/>',
};
const sizes = {std: [16.5, 1.55], cmp: [14.5, 1.75], mic: [12.5, 2]};
export function icon(name, {size = 'cmp', duotone = false, className = ''} = {}) {
  if (!Object.hasOwn(shapes, name) || !Object.hasOwn(sizes, size)) return '';
  const [width, stroke] = sizes[size];
  const cls = [className.replace(/[^\w -]/g, ''), `ic-${size}`, duotone && 'ic-duo'].filter(Boolean).join(' ');
  return `<svg class="${cls}" aria-hidden="true" width="${width}" height="${width}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">${shapes[name]}</svg>`;
}
