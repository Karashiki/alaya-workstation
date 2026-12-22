'use strict';

// All three inputs belong to the selected project. Group for display only.
function projectAlbums(images, artifacts, runs, notes=[]) {
  const recent = (a,b) => String(b.modifiedAt || b.createdAt || '').localeCompare(String(a.modifiedAt || a.createdAt || ''));
  const hashes = new Set(images.map(image=>image.hash?.trim()).filter(Boolean));
  const artRuns = new Set(runs.filter(run=>run.kind==='art' && run.id).map(run=>run.id));
  const albums = {final:[],draft:[],preview:[],other:[]};
  const explicit = new Map(notes.filter(n=>n.hash && Object.hasOwn(albums,n.purpose)).map(n=>[n.hash,n.purpose]));
  const adopted = new Set(artifacts.filter(a=>a.kind==='image' && a.adopted && !a.deleted && a.hash).map(a=>a.hash));

  function purpose(image) {
    if(explicit.has(image.hash)) return explicit.get(image.hash);
    if(adopted.has(image.hash)) return 'final';
    // Only a display suggestion for an unlabelled image. No engine-specific directory rules.
    const path = (image.path || image.name || '').replaceAll('\\','/').toLowerCase();
    const words = path.split(/[\s/._-]+/);
    // Art runs can include review screenshots alongside their source artwork.
    if (/(^|\/)previews?([/._-]|$)/.test(path)
      || words.some(word=>/^(reviews?|screenshots?|tests?|proofs?|evidence|测试|验收|复审|评审)$/.test(word))
      || /预览|截图|测试图|测试结果|取证|复审对照|验收对照/.test(path)) return 'preview';

    if (artRuns.has(image.runId) || path.startsWith('generated/')
      || /(?:^|\/)art-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.png$/.test(path)
      || words.some(word=>/^(drafts?|sketch(es)?|originals?|artwork|concepts?)$/.test(word))
      || (!image.path && /(?:^|\/)sources?\//.test(path))
      || /原稿|原画|原图|草稿|草图|线稿|创作稿|设计稿|概念稿|手稿|初稿|源图/.test(path)) return 'draft';
    return image.path ? 'final' : 'other';
  }

  // Keep each live path, even when multiple files have the same content. Only
  // snapshots with a known hash can be folded into another image.
  for (const image of images) albums[purpose(image)].push(image);
  const snapshots = artifacts.filter(a=>a.kind==='image' && !a.deleted).sort(recent);
  const unique = new Map();
  for (const item of snapshots) {
    const hash = item.hash?.trim();
    if (hashes.has(hash)) continue;
    const key = hash || item;
    const match = unique.get(key);
    if (!match) unique.set(key,{item,album:purpose(item)});
    // A renamed copy can still inherit a clear purpose from its older source.
    else if (match.album==='other') match.album=purpose(item);
  }
  for (const {item,album} of unique.values()) albums[album].push(item);
  for (const items of Object.values(albums)) items.sort(recent);
  return [
    {id:'final',title:'正式素材',items:albums.final},
    {id:'draft',title:'创作稿',items:albums.draft},
    {id:'preview',title:'预览与测试',items:albums.preview},
    {id:'other',title:'待整理',items:albums.other}
  ];
}
