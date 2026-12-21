import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const routes=JSON.parse(await fs.readFile(new URL('../reports/migration-routes.json',import.meta.url),'utf8'));
test('every inventoried source file is present in a clean checkout',async()=>{
 const inventory=JSON.parse(await fs.readFile(new URL('../reports/source-inventory.json',import.meta.url),'utf8'));
 const bundle = new URL('../tool-src/inside-ai/assets/', import.meta.url);
 const entry = await fs.readFile(new URL('inside-ai.js', bundle), 'utf8');
 await Promise.all(inventory.importedFiles.map(async file=>{
   // Match hashed Vite chunks by their original roles. Each current file
   // must be unique, loaded by Inside AI and included in the site build.
   const chunk = file.source.match(/^inside-ai\/assets\/(assets\/worker|ex[1-4])-[\w-]+\.js$/);
   if (!chunk) return fs.access(new URL('../'+file.destination,import.meta.url));
   const dir = chunk[1].startsWith('assets/') ? 'assets/' : '';
   const name = chunk[1].slice(dir.length);
   const files = (await fs.readdir(new URL(dir || '.', bundle))).filter(f=>f.startsWith(name+'-') && f.endsWith('.js'));
   assert.equal(files.length, 1, chunk[1]);
   assert.ok(entry.includes(files[0]), files[0]);
   assert.ok(routes.staticFiles.includes('/inside-ai/assets/'+dir+files[0]), files[0]);
   await fs.access(new URL(dir+files[0], bundle));
 }));
});
test('Traveller and external launch addresses remain at their original hosts',()=>{
 assert.ok(routes.retainedLaunchUrls.includes('https://tedt.org/RPG/Traveller/Character-Sheet.html'));
 assert.ok(routes.retainedLaunchUrls.includes('https://tedt.org/RPG/Traveller/Ship-Sheet.html'));
 assert.ok(routes.retainedLaunchUrls.includes('https://islands.tedt.org/'));
 assert.ok(routes.retainedLaunchUrls.includes('https://randomtables.tedt.org/'));
 assert.equal(routes.catalog.filter(t=>t.migrated&&t.launch.includes('/RPG/Traveller/')).length,0);
 assert.ok(routes.retainedOriginalUrlPrefixes.includes('/RPG/Traveller/'));
 assert.ok(!routes.catalogRedirects.some(r=>r.from.includes('traveller')));
});
test('short URLs, descriptions, and related applications have complete destinations',()=>{
 assert.equal(routes.catalog.find(t=>t.slug==='morph').launch,'https://tools.tedt.org/morph.html');
 for(const p of ['/inside-ai/','/game-theory/','/math-guide/','/RPG/world-map.html','/RPG/tile-map-viewer.html'])assert.ok(routes.migratedPages.includes(p),p);
 assert.ok(routes.catalogRedirects.some(r=>r.from==='/tools/morph/'&&r.to==='/about/morph/'));
 assert.ok(routes.catalog.filter(t=>t.slug.startsWith('osr-tools-')).length>=42);
});
test('published catalog excludes the unpublished example record and has unique launch URLs',()=>{
 assert.ok(!routes.catalog.some(t=>t.launch.startsWith('https://example.com')));
 assert.equal(new Set(routes.catalog.map(t=>t.slug)).size,routes.catalog.length);
 assert.equal(new Set(routes.catalog.map(t=>t.launch)).size,routes.catalog.length);
});
test('the preview Worker is restricted to the new tool origin and source',async()=>{
 const source=await fs.readFile(new URL('../worker/src/worker.mjs',import.meta.url),'utf8');
 assert.ok(source.includes("const PAGE = 'https://tools.tedt.org/social-bot-check.html'"));
 assert.ok(source.includes('url.origin !== new URL(PAGE).origin'));
});
