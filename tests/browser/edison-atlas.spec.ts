import {test, expect} from '@playwright/test';
import {routeHeaderAssets} from '../shared-header.mjs';

test.beforeEach(async ({page}) => { await routeHeaderAssets(page); });

test('returning visitors load matching modules, hexes and route data even with stale cached files', async ({page}) => {
  const staleRequests: string[] = [];
  await page.route(/\/edison-atlas\/js\/(app|map)\.js$/, async route => {
    staleRequests.push(route.request().url());
    await route.fulfill({contentType:'application/javascript',body:'throw new Error("stale stable module");'});
  });
  await page.route(/\/edison-atlas\/data\/(atlas\.json|hexes\.bin|sce-portals\.json)$/, async route => {
    staleRequests.push(route.request().url());
    await route.fulfill({body:'old incompatible snapshot'});
  });
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008');
  await expect(page.locator('#loading')).toBeHidden();
  const modules = await page.evaluate(async () => {
    const imports = JSON.parse(document.querySelector('script[type="importmap"]')!.textContent!).imports;
    const datasets = JSON.parse(document.querySelector('#atlas-data-revisions')!.textContent!);
    const paths = [imports['./js/app.js'], imports['./js/map.js'], datasets['data/atlas.json'],
      datasets['data/hexes.bin'], datasets['data/sce-portals.json']];
    return Promise.all(paths.map(async (url: string) => {
      const bytes = await (await fetch(url)).arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return {url,digest:Array.from(hash, byte => byte.toString(16).padStart(2,'0')).join('').slice(0,16)};
    }));
  });
  expect(staleRequests).toEqual([]);
  expect(modules[0].url).toBe(`./js/app.${modules[0].digest}.js`);
  expect(modules[1].url).toBe(`./js/map.${modules[1].digest}.js`);
  expect(modules[2].url).toBe(`data/atlas.${modules[2].digest}.json`);
  expect(modules[3].url).toBe(`data/hexes.${modules[3].digest}.bin`);
  expect(modules[4].url).toBe(`data/sce-portals.${modules[4].digest}.json`);
});

test('panning detailed terrain avoids one display-canvas fill per hex', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008&layers=water,art');
  await expect(page.locator('#loading')).toBeHidden();
  const fills = await page.evaluate(async () => {
    const nextFrame = () => new Promise(requestAnimationFrame);
    await nextFrame();
    const canvas = document.querySelector<HTMLCanvasElement>('#base')!;
    const context = canvas.getContext('2d')!;
    const fill = context.fill;
    let count = 0;
    // Safari's expensive work happens after these commands return. Count hex
    // fills on the visible canvas so this also catches the regression in Chromium CI.
    context.fill = new Proxy(fill, {
      apply(target, receiver, args) {
        if (!args.length) count++;
        return Reflect.apply(target, receiver, args);
      },
    });
    try {
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight'}));
      await nextFrame();
      await nextFrame();
      return count;
    } finally {
      context.fill = fill;
    }
  });
  await expect(page).not.toHaveURL(/x=120\.131(?:&|$)/);
  expect(fills).toBeLessThan(32);
});

test('a fractional pan reuses terrain and crossing the cache edge paints only exposed strips', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008&layers=utility,places,roads,water,art&tile=117,306&place=0619990');
  await expect(page.locator('#loading')).toBeHidden();
  const result = await page.evaluate(async () => {
    const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
    const proto = HexMap.prototype;
    const original = proto.paintLandscape;
    const areas: number[] = [];
    const reliefFractions: number[] = [];
    let fullSize = 0;
    const afterFrame = () => new Promise(requestAnimationFrame);
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    // Capture the real map on the next normal keyboard repaint.
    const draw = proto.draw;
    const received = new Promise<any>(resolve => {
      proto.draw = function(...args: any[]) { draw.apply(this,args); resolve(this); };
    });
    let map;
    try {
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
      map = await received;
    } finally { proto.draw = draw; }
    await afterFrame();
    map.draw();
    while (!map.zoomPreview) await afterFrame();
    fullSize = map.landscapeInk.canvas.width * map.landscapeInk.canvas.height;
    proto.paintLandscape = function(ctx: CanvasRenderingContext2D, ...args: any[]) {
      areas.push(ctx.canvas.width * ctx.canvas.height);
      const drawImage = ctx.drawImage;
      ctx.drawImage = new Proxy(drawImage, {apply(target, receiver, argList) {
        if (argList[0] === map.m.image) {
          const [image,,,sw,sh] = argList;
          reliefFractions.push(argList.length===9 ? sw*sh/(image.width*image.height) : 1);
        }
        return Reflect.apply(target,receiver,argList);
      }});
      try { return original.call(this,ctx,...args); } finally { ctx.drawImage = drawImage; }
    };
    try {
      const [x,y,z,s] = [map.x,map.y,map.z,map.scale];
      map.go(x+.375/s,y+.25/s,z);
      await afterFrame(); await wait(350);
      const fractional = areas.splice(0);
      map.go(x+200/s,y+70/s,z);
      await afterFrame(); await wait(350);
      const exposed = areas.splice(0);
      // An export must be able to request precise native pixels immediately.
      map.zoom(1.13); await afterFrame();
      map.draw();
      return {fractional,exposed,fullSize,reliefFractions,exportScale:map.landscape.s,cameraScale:map.scale};
    } finally { proto.paintLandscape = original; }
  });
  expect(result.fractional).toEqual([]);
  expect(result.exposed.length).toBeGreaterThan(0);
  expect(result.exposed.reduce((a,b)=>a+b,0)).toBeLessThan(result.fullSize/2);
  expect(result.reliefFractions.length).toBeGreaterThan(0);
  expect(Math.max(...result.reliefFractions)).toBeLessThan(.05);
  expect(result.exportScale).toBe(result.cameraScale);
});

test('a settled zoom finishes at native detail and a layer change cancels old zoom work', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008&layers=roads,water,art');
  await expect(page.locator('#loading')).toBeHidden();
  const {native,correctLayer,patches} = await page.evaluate(async () => {
    const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
    const proto = HexMap.prototype, draw = proto.draw, paint = proto.paintLandscape;
    const nextFrame = () => new Promise(requestAnimationFrame);
    const received = new Promise<any>(resolve => {
      proto.draw = function(...args: any[]) { draw.apply(this,args); resolve(this); };
    });
    let m;
    try {
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
      m = await received;
    } finally { proto.draw = draw; }
    m.draw();
    let patches = 0;
    proto.paintLandscape = function(ctx: CanvasRenderingContext2D,...args: any[]) {
      if (ctx.canvas.height < m.canvas.height) patches++;
      return paint.call(this,ctx,...args);
    };
    try {
      m.zoom(1.1);
      for (let i=0; i<150 && m.landscape.s!==m.scale; i++) await nextFrame();
      const native = m.landscape.s===m.scale;
      m.zoom(1.1);
      const previous = patches;
      for (let i=0; i<150 && patches===previous; i++) await nextFrame();
      document.querySelector<HTMLButtonElement>('[data-overlay="roads"]')!.click();
      await nextFrame();
      const current = m.landscape;
      await new Promise(r => setTimeout(r,400));
      return {native,patches,correctLayer:!m.opts.roads && m.landscape===current};
    } finally { proto.paintLandscape = paint; }
  });
  expect(native).toBe(true);
  expect(patches).toBeGreaterThan(1);
  expect(correctLayer).toBe(true);
});

test('both zoom buttons present a preview before rendering the exact scale', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008&layers=places,roads,water,art');
  await expect(page.locator('#loading')).toBeHidden();
  const sizes = await page.evaluate(async () => {
    const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
    const proto = HexMap.prototype, draw = proto.draw;
    const got = new Promise<any>(resolve => {
      proto.draw = function(...args: any[]) { draw.apply(this,args); resolve(this); };
    });
    let map;
    try {
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
      map = await got;
    } finally { proto.draw = draw; }
    map.draw();
    while (!map.zoomPreview) await new Promise(requestAnimationFrame);
    const paint = map.paintLandscape;
    let paints = 0;
    map.paintLandscape = function(...args: any[]) { paints++; return paint.apply(this, args); };
    const results = [];
    for (const selector of ['#zoom-in','#zoom-out']) {
      const oldScale = map.scale;
      paints = 0;
      document.querySelector<HTMLButtonElement>(selector)!.click();
      await new Promise(requestAnimationFrame);
      const preview = map.landscape.s === oldScale && map.scale !== oldScale;
      const previewPaints = paints;
      const underlay = selector==='#zoom-in' || map.zoomPreview?.s < map.scale;
      for (let n=0; n<240 && map.landscape.s!==map.scale; n++) await new Promise(requestAnimationFrame);
      results.push([preview, underlay, previewPaints, map.landscape.s===map.scale]);
    }
    map.paintLandscape = paint;
    return results;
  });
  expect(sizes).toEqual([[true,true,0,true],[true,true,0,true]]);
});

for (const missing of [false, true]) {
  test(`terrain brushes ${missing ? 'fall back when the texture sheet is unavailable' : 'reuse the decoded artwork before a first zoom'}`, async ({page}) => {
    let blocked = 0;
    if (missing) await page.route(/\/assets\/terrain-patterns-[12]x\.png$/, r => { blocked++; return r.abort(); });
    await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008');
    await expect(page.locator('#loading')).toBeHidden();
    const result = await page.evaluate(async () => {
      const {makePattern} = await import(new URL('js/usaciv/render/art/sprites.js', document.baseURI).href);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 200;
      const ctx = canvas.getContext('2d')!;
      let repaints = 0;
      // This low-detail snow brush has never been drawn in the Duarte view.
      const pattern = makePattern(ctx, 'terrain-tex:snow@0.55', 200, Math.min(devicePixelRatio, 2),
        (ink: CanvasRenderingContext2D) => { repaints++; ink.fillRect(0, 0, 200, 200); });
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, 200, 200);
      return {repaints, ink: ctx.getImageData(0, 0, 200, 200).data.some((v, i) => i % 4 === 3 && v > 0)};
    });
    if (missing) expect(blocked).toBeGreaterThan(0);
    expect(result).toEqual({repaints: missing ? 1 : 0, ink: true});
    await page.locator('#zoom-in').click();
    await expect(page).not.toHaveURL(/z=23\.008(?:&|$)/);
  });
}

for (const blocked of [false, true]) {
  test(`native zoom detail ${blocked ? 'recovers when the worker cannot load' : 'comes from bounded background patches'}`, async ({page}) => {
    if (blocked) await page.route(/\/js\/terrain-painter(?:\.[a-f0-9]+)?\.js$/, route => route.abort());
    await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008&layers=utility,places,roads,water,art');
    await expect(page.locator('#loading')).toBeHidden();
    const result = await page.evaluate(async () => {
      const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
      const proto = HexMap.prototype, draw = proto.draw;
      const got = new Promise<any>(resolve => {
        proto.draw = function(...args: any[]) { draw.apply(this, args); resolve(this); };
      });
      let map;
      try {
        document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
        map = await got;
      } finally { proto.draw = draw; }
      map.draw();
      const service = map.terrainRaster, paint = service.paint.bind(service);
      const sizes: number[][] = [];
      let calls = 0;
      service.paint = async (...args: any[]) => {
        calls++;
        const image = await paint(...args);
        if (image) sizes.push([image.width, image.height]);
        return image;
      };
      const frame = () => new Promise(requestAnimationFrame);
      document.querySelector<HTMLButtonElement>('#zoom-in')!.click();
      await frame();
      for (let i=0; i<400 && map.landscape.s!==map.scale; i++) await frame();
      const ready = map.landscape.s===map.scale;
      // An exact PNG must stay authoritative even if an old worker reply is in flight.
      map.zoom(.9);
      await frame();
      const previous = calls;
      if (service.available) {
        for (let i=0; i<60 && calls===previous; i++) await frame();
      }
      map.draw();
      const exact = map.landscape;
      await new Promise(r => setTimeout(r,300));
      return {ready, authoritative: map.landscape===exact && exact.s===map.scale,
              available:service.available, sizes, ratio:map.dpr};
    });
    expect(result.ready).toBe(true);
    expect(result.authoritative).toBe(true);
    expect(result.available).toBe(!blocked);
    if (blocked) expect(result.sizes).toEqual([]);
    else {
      expect(result.sizes.length).toBeGreaterThan(1);
      for (const [w,h] of result.sizes) {
        expect(w).toBeLessThanOrEqual(384*result.ratio + 1);
        expect(h).toBeLessThanOrEqual(128*result.ratio + 1);
      }
    }
  });
}

test('cooling center directory opens and shares the actual one-mile hex', async ({page}) => {
  await page.goto('/edison-atlas/#report=cooling');
  await expect(page.getByRole('heading', {name:'Cooling centers in SCE territory'})).toBeVisible();
  const search = page.getByRole('searchbox', {name:'Facility, city, street or ZIP'});
  await search.fill('Palomares Park');
  await expect(page.locator('#cooling-table tbody tr:visible')).toHaveCount(1);
  await page.getByRole('button', {name:'Palomares Park Community Center'}).click();
  await expect(page.locator('#side-body')).toContainText('499 E Arrow Highway');
  await expect(page.locator('#side-body')).toContainText('Cooling centers in this hex');
  await page.getByRole('button', {name:'Share view'}).click();
  const link = new URL(await page.locator('#share-url').inputValue());
  const view = new URLSearchParams(link.hash.slice(1));
  expect(link.pathname).toBe('/edison-atlas/');
  expect(view.get('lens')).toBe('sceCooling');
  expect(view.get('tile')).toBe('129,311');
});

test('switching roads off and on repaints the cached landscape at the same camera', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008&layers=roads');
  const roads = page.locator('[data-overlay="roads"]');
  await expect(roads).toHaveAttribute('aria-checked', 'true');
  const picture = () => page.locator('#base').evaluate(async (canvas: HTMLCanvasElement) => {
    await new Promise(requestAnimationFrame);
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const hash = await crypto.subtle.digest('SHA-256', pixels.data);
    return Array.from(new Uint8Array(hash));
  });
  const withRoads = await picture();
  await roads.click();
  await expect.poll(picture).not.toEqual(withRoads);
  await roads.click();
  await expect.poll(picture).toEqual(withRoads);
});

test('one-mile planning data distinguishes partial polygons and overlapping source bands', async ({page}) => {
  await page.goto('/edison-atlas/#lens=projectCoverage&tile=83,53&x=83.5&y=45.9&z=25');
  await expect(page.locator('.lens-callout strong')).toHaveText('14.17%');
  const panel = page.locator('#side-body');
  await expect(panel).toContainText('SCE planning in this hex');
  await expect(panel).toContainText('3 records');
  await expect(panel).toContainText('32.56% mapped');
  await panel.locator('.band-coverage summary').first().click();
  await expect(panel.locator('.band-coverage[open]')).toContainText('Above 5 MW');
  await page.goto('/edison-atlas/#lens=fire&tile=163,146&x=163&y=126.44&z=25');
  await expect(page.locator('.lens-callout')).toContainText('Largest area in the hex');
  await expect(page.locator('.lens-callout strong')).toHaveText('Outside tiers 2–3');
});

test('fire colors the clicked hex by area and shows the complete percentage split', async ({page}) => {
  // The point lookup for this hex was Tier 2. Tier 3 covers 82.19% of the SCE area.
  await page.goto('/edison-atlas/#lens=fire&x=154.5&y=276.262&z=25&layers=');
  const base = page.locator('canvas#base');
  await expect.poll(() => base.evaluate((element: HTMLCanvasElement) => {
    const context = element.getContext('2d')!;
    return Array.from(context.getImageData(Math.floor(element.width/2), Math.floor(element.height/2), 1, 1).data);
  })).toEqual([185, 86, 64, 255]);
  const canvas = page.locator('canvas#map');
  const bounds = (await canvas.boundingBox())!;
  await canvas.click({position:{x:bounds.width/2, y:bounds.height/2}});
  await expect(page.locator('.lens-callout strong')).toHaveText('Tier 3 · Extreme');
  const coverage = page.locator('section.detail-section').filter({has:page.getByRole('heading', {name:'Fire tier coverage'})});
  for (const [label, share] of [['Tier 3 · Extreme','82.19%'],['Tier 2 · Elevated','17.68%'],['Outside tiers 2–3','0.13%']]) {
    await expect(coverage.locator('.fact').filter({hasText:label}).locator('b')).toHaveText(share);
  }
});

test('reopening a scrolled phone inspector brings all fire percentages into view', async ({page}) => {
  await page.setViewportSize({width:390, height:844});
  await page.goto('/edison-atlas/#lens=fire&tile=154,319&x=154.5&y=276.262&z=25&layers=');
  const body = page.locator('#side-body');
  const coverage = body.locator('section.detail-section').filter({has:page.getByRole('heading', {name:'Fire tier coverage'})});
  await expect(coverage).toBeInViewport({ratio:1});
  await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(coverage).not.toBeInViewport();
  await page.locator('#mobile-close').click();
  const canvas = page.locator('canvas#map');
  const bounds = (await canvas.boundingBox())!;
  await canvas.click({position:{x:bounds.width/2, y:bounds.height/2}});
  await expect(coverage).toBeInViewport({ratio:1});
  await expect(coverage).toContainText('82.19%');
});

test('planning inventory, local religion sources, and both downloads are available', async ({page}) => {
  await page.goto('/edison-atlas/#report=planning');
  const body = page.locator('#dialog-body');
  await expect(body).toContainText('94 layers and tables');
  await expect(body).toContainText('2035');
  await body.getByRole('button', {name:'Religion',exact:true}).click();
  await expect(body).toContainText('West Valley');
  await expect(body.getByRole('link', {name:'Study variables and geography'})).toBeVisible();
  await page.getByRole('button', {name:'Close dialog'}).click();
  await page.getByRole('button', {name:'Sources',exact:true}).click();
  await expect(body.getByRole('link', {name:'Download offline atlas'})).toHaveAttribute('href','Edison-Atlas-offline.zip');
  await expect(body.getByRole('link', {name:'Download one-mile GIS data'})).toHaveAttribute('href','data/SCE-one-mile-hexes.zip');
});

test('Los Angeles banner separates city and metro populations and links related profiles', async ({page}) => {
  await page.goto('/edison-atlas/#metro=31080');
  const side = page.locator('#sidebar');
  await expect(side).toHaveAttribute('data-profile', 'metro');
  await expect(side).toContainText('12,844,441');
  await expect(side.locator('.yield-tile .val')).toHaveText(['23.7K','947K','$1.35T','854K','229K']);
  // The upper nameplate and the yield strip are adjacent hit targets on the real canvas.
  const hit = await page.evaluate(async () => {
    const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
    const original = HexMap.prototype.draw;
    const nextDraw = new Promise<any>(resolve => {
      HexMap.prototype.draw = function(...args: any[]) { original.apply(this, args); resolve(this); };
    });
    try {
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight'}));
      const map = await nextDraw;
      const row = map.labels.find((label: any) => label.kind === 'metro' && label.id === '31080');
      return {x: (row.x0 + row.x1) / 2, y: (row.y0 + row.y1) / 2, nameY: row.y0 - 5};
    } finally { HexMap.prototype.draw = original; }
  });
  await page.locator('#map').click({position:{x:hit.x, y:hit.y}});
  await expect(side).toHaveAttribute('data-profile', 'metro');
  await page.locator('#map').click({position:{x:hit.x, y:hit.nameY}});
  await expect(side).toHaveAttribute('data-profile', 'place');
  await expect(side).toContainText('3,857,263');
  await expect(side).toContainText('$81,939');
  await side.locator('[data-profile-kind="county"][data-id="06037"]').click();
  await expect(side).toContainText('Electricity use');
  await expect(page).toHaveURL(/county=06037/);
  await page.reload();
  await expect(side).toHaveAttribute('data-profile','county');
  await side.locator('[data-profile-kind="state"]').click();
  await expect(side.locator('.yield-tile .rank')).toHaveCount(5);
  await side.locator('[data-profile-kind="metro"][data-id="31080"]').click();
  await expect(page).toHaveURL(/metro=31080/);
});

test('partial military and protected-land hexes expose native land-access shares', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&tile=137,140&x=137&y=121.24&z=10&layers=water,art');
  const side = page.locator('#sidebar');
  await expect(side).toHaveAttribute('data-profile','hex');
  await expect(side).toContainText('20.69%');
  await expect(page.locator('#legend')).toContainText('Military / restricted land');
  await side.getByRole('button',{name:'Map layers'}).click();
  await side.getByRole('switch',{name:'Military & restricted land'}).click();
  await expect(page.locator('#legend')).not.toContainText('Military / restricted land');
  await expect(page).toHaveURL(/access=off/);
  await page.reload();
  await expect(side.getByRole('switch',{name:'Military & restricted land'})).toHaveAttribute('aria-checked','false');
  await page.goto('/edison-atlas/#tile=50,-25');
  await expect(side).toContainText('no public access');
  await expect(side).toContainText('83.3%');
});

test('a narrow screen keeps the map visible above the regional sheet', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await page.goto('/edison-atlas/#state=06');
  const side = page.locator('#sidebar');
  await expect(side).toHaveAttribute('data-profile','state');
  const box = await side.boundingBox();
  expect(box!.y).toBeGreaterThan(100);
  expect(box!.width).toBeLessThanOrEqual(390);
  await side.locator('[data-profile-kind="metro"][data-id="31080"]').click();
  await expect(side).toContainText('12,844,441');
  await expect(page).toHaveURL(/metro=31080/);
});

test('metro ribbon hit targets stay clear of overlapping utility icons at regional and street zoom', async ({page}) => {
  await page.setViewportSize({width:1400,height:860});
  await page.goto('/edison-atlas/#metro=31080');
  await expect(page.locator('#sidebar')).toHaveAttribute('data-profile','metro');
  const checks = await page.evaluate(async () => {
    const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
    const original = HexMap.prototype.draw;
    const nextDraw = new Promise<any>(resolve => {
      HexMap.prototype.draw = function(...args: any[]) { original.apply(this, args); resolve(this); };
    });
    let map;
    try {
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
      map = await nextDraw;
    } finally { HexMap.prototype.draw = original; }
    const rows = [];
    // Drive different reporting scales around the same namesake city and always
    // test exactly where each visible economic icon is painted.
    for (const scale of [1.6, 7.9995, 12, 22, 30]) {
      map.go(map.place.x, map.place.y, scale / map.base);
      map.draw();
      const latched = map.labels.find((l: any) => l.kind === 'metro' && l.id === '31080');
      const transitions = [0.1,0.3,0.5,0.7,0.9].map(f => {
        const x = latched.x0 + (latched.x1 - latched.x0) * f;
        const y = (latched.y0 + latched.y1) / 2;
        return map.hitLabel([x,y])?.kind;
      });
      rows.push(transitions);
    }
    return rows;
  });
  for (const row of checks) expect(row).toEqual(['metro','metro','metro','metro','metro']);
});

test('the territory map opens with separately switchable grid lines and clickable substation symbols', async ({page}) => {
  await page.goto('/edison-atlas/');
  const legend = page.locator('#legend');
  await expect(legend).toContainText('DRPEP route coverage');
  const panel = page.locator('#utility-panel');
  await page.locator('#utility-menu').click();
  for (const kind of ['transmission', 'distribution', 'substations']) {
    await expect(panel.locator('[data-grid-filter="' + kind + '"]')).toBeChecked();
  }
  const overview = () => page.locator('#mini').evaluate((c: HTMLCanvasElement) => c.toDataURL());
  const withBothNetworks = await overview();
  await panel.locator('[data-grid-filter="transmission"]').click();
  await expect.poll(overview).not.toEqual(withBothNetworks);
  await expect(legend).not.toContainText('Transmission');
  await expect(legend).toContainText('Distribution');
  await page.locator('#utility-menu').click();
  await expect(page).toHaveURL(/gridlayers=/);
  await page.reload();
  await expect(legend).not.toContainText('Transmission');
  await expect(legend).toContainText('Substations');

  const hit = await page.evaluate(async () => {
    const {HexMap} = await import(new URL('js/map.js', document.baseURI).href);
    const draw = HexMap.prototype.draw;
    const next = new Promise<any>(resolve => {
      HexMap.prototype.draw = function(...args: any[]) { draw.apply(this,args); resolve(this); };
    });
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    const bounds = canvas.getBoundingClientRect();
    try {
      canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
      const map = await next;
      for (const label of map.labels.filter((v: any) => v.kind === 'substation')) {
        const x = (label.x0 + label.x1) / 2, y = (label.y0 + label.y1) / 2;
        if (map.hitLabel([x,y]) === label && document.elementFromPoint(bounds.x+x,bounds.y+y) === canvas)
          return {x,y,count:label.p.count};
      }
      throw new Error('No visible substation marker at the territory zoom');
    } finally { HexMap.prototype.draw = draw; }
  });
  await page.locator('#map').click({position:{x:hit.x,y:hit.y}});
  const side = page.locator('#side-body');
  await expect(side.getByRole('heading', {name:'Substations',exact:true})).toBeVisible();
  await expect(side.locator('.lens-callout strong')).toContainText(hit.count + ' substation record');
  await expect(page).toHaveURL(/stationarea=/);
  await page.reload();
  await expect(side.locator('.lens-callout strong')).toContainText(hit.count + ' substation record');
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=30');
  await expect(legend.locator('#grid-scale-note')).toHaveText('DRPEP routes · shorter distribution branches shown');
  await expect(legend.locator('#grid-coverage-overlap')).toBeHidden();
  await expect(legend).toContainText('Transmission');
  await expect(legend).toContainText('Distribution');
  await page.getByRole('button', {name:'Fit full territory',exact:true}).click();
  await expect(legend.locator('#grid-scale-note')).toHaveText('DRPEP route coverage · 1 mile per pixel');
});

test('the route overlay preserves the location of every source pixel at the atlas projection bounds', async ({page}) => {
  await page.goto('/edison-atlas/');
  await expect(page.locator('#loading')).toBeHidden();
  const comparison = await page.evaluate(async () => {
    const {loadGridImages, drawGridLines} = await import(new URL('js/grid-network.js', document.baseURI).href);
    const {network} = await (await fetch('data/sce-portals.json')).json();
    const grid = await loadGridImages(network);
    const [left,top,right,bottom]=network.bounds;
    const width=right-left,height=bottom-top;
    const canvas=document.createElement('canvas');
    canvas.width=width; canvas.height=height;
    const c=canvas.getContext('2d')!;
    const bounds=new Path2D(); bounds.rect(left,top,width,height);
    const swaps=[];
    for (const name of ['transmission','distribution','both']) {
      c.setTransform(1,0,0,1,-left,-top);
      c.clearRect(left,top,width,height);
      const filters=new Set(name==='both' ? ['transmission','distribution'] : [name]);
      drawGridLines(c,grid,filters,1,bounds);
      const output=c.getImageData(0,0,width,height).data;
      const original=grid.images[name].getContext('2d').getImageData(0,0,width,height).data;
      let differences=0;
      for(let i=3;i<output.length;i+=4)
        if((output[i]>0)!==(original[i]>0)) differences++;
      swaps.push(differences);
    }
    return {projection:network.projection,pixel:network.pixelMiles,swaps};
  });
  expect(comparison).toEqual({projection:3310,pixel:1,swaps:[0,0,0]});
});

test('off-grid DRPEP strokes keep their geographic alignment and screen width across hexes and zooms', async ({page}) => {
  await page.goto('/edison-atlas/');
  await expect(page.locator('#loading')).toBeHidden();
  const results = await page.evaluate(async () => {
    const {drawGridLines,loadGridImages} = await import(new URL('js/grid-network.js',document.baseURI).href);
    const {HexMap} = await import(new URL('js/map.js',document.baseURI).href);
    const original = HexMap.prototype.setLens;
    let map: any;
    try {
      HexMap.prototype.setLens = function(...args: any[]) { map = this; return original.apply(this,args); };
      document.querySelector<HTMLButtonElement>('#side-body [data-lens="terrain"]')!.click();
    } finally { HexMap.prototype.setLens = original; }
    const network = map.m.portals.network, corridors = network.corridors, unit = corridors.units;
    const widths: number[] = [];
    for (const kind of ['transmission','distribution']) {
      // Isolate an actual oblique stroke extending across a mile boundary.
      // Register the scan to its source position, before applying the renderer.
      let sample: number[][] | undefined;
      for (const [ox,oy,segments] of corridors[kind]) {
        for (let i=0;i<segments.length;i+=4) {
          const coords = segments.slice(i,i+4);
          const a=(ox+coords[0])/unit, b=(oy+coords[1])/unit;
          const u=(ox+coords[2])/unit, v=(oy+coords[3])/unit;
          if (Math.hypot(u-a,v-b)<0.4 || Math.abs(u-a)<0.1 || Math.abs(v-b)<0.1 ||
              Math.abs(Math.abs(u-a)-Math.abs(v-b))<0.05) continue;
          if (Math.floor(a)===Math.floor(u) && Math.floor(b)===Math.floor(v)) continue;
          sample=[[ox,oy],coords,[a,b,u,v]]; break;
        }
        if (sample) break;
      }
      if (!sample) throw Error('Missing oblique corridor control');
      const [[ox,oy],coords,[a,b,u,v]]=sample;
      const fixture={...corridors,transmission:[],distribution:[],branches:[],[kind]:[[ox,oy,coords]]};
      const grid=await loadGridImages({...network,corridors:fixture});
      const x=(a+u)/2,y=(b+v)/2,len=Math.hypot(u-a,v-b), cos=(u-a)/len,sin=(v-b)/len;
      for (const dpr of [1,2]) for (const scale of [6,18,42]) {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64*dpr;
        const c = canvas.getContext('2d')!, px = scale*dpr, ctr = 32*dpr;
        c.setTransform(px*cos,-px*sin,px*sin,px*cos,ctr-px*(cos*x+sin*y),ctr-px*(-sin*x+cos*y));
        drawGridLines(c,grid,new Set([kind]),scale,null,{x0:x-1,x1:x+1,y0:y-1,y1:y+1});
        const scan = c.getImageData(ctr,0,1,canvas.height).data;
        let visible = 0;
        if (scan[4*ctr+3]<170) throw Error('Route moved away from the DRPEP control');
        for (let p=3;p<scan.length;p+=4) if (scan[p]>65) visible++;
        widths.push(visible/dpr);
      }
    }
    map.go(119,264,14/map.base); map.draw();
    const drawn = map.powerGrid.frame, cell = map.cellAt(119,264), hexGrid = map.opts.grid;
    map.opts.grid = !hexGrid; map.draw();
    const independent = cell >= 0 && map.cellAt(119,264) === cell && drawn === map.powerGrid.frame;
    map.opts.grid = hexGrid; map.draw();
    map.zoom(1.2);
    const stroke = CanvasRenderingContext2D.prototype.stroke, widthsDuringPreview: number[] = [];
    try {
      CanvasRenderingContext2D.prototype.stroke = function(...args: any[]) {
        if(this.canvas===map.powerGrid.canvas && ['#803758','#126464','#2d3670'].includes(String(this.strokeStyle)))
          widthsDuringPreview.push(this.lineWidth*this.getTransform().a/map.dpr);
        return Reflect.apply(stroke,this,args);
      };
      map.draw(false);
    } finally { CanvasRenderingContext2D.prototype.stroke = stroke; }
    return {widths, independent, cachedTerrain:map.landscape.s!==map.scale,
      nativeGrid:map.powerGrid.frame.px===map.scale*map.dpr, widthsDuringPreview};
  });
  expect(results.widths).toHaveLength(12);
  expect(results.independent).toBe(true);
  for (const width of results.widths) { expect(width).toBeGreaterThanOrEqual(2); expect(width).toBeLessThanOrEqual(4); }
  expect(results.cachedTerrain).toBe(true);
  expect(results.nativeGrid).toBe(true);
  expect(results.widthsDuringPreview.length).toBeGreaterThan(0);
  for (const width of results.widthsDuringPreview)
    expect(Math.min(Math.abs(width-1.25),Math.abs(width-2.4))).toBeLessThan(0.001);
});

test('a close-up distribution branch appears at the detail zoom and clicks through to its hex', async ({page}) => {
  await page.goto('/edison-atlas/#lens=terrain&x=119&y=264&z=32&layers=utility,grid,art&resources=&gridlayers=transmission,distribution');
  await expect(page.locator('#loading')).toBeHidden();
  const mark = await page.evaluateHandle(async () => {
    const {HexMap} = await import(new URL('js/map.js',document.baseURI).href);
    let m: any;
    const setLens = HexMap.prototype.setLens;
    try {
      HexMap.prototype.setLens = function(...args: any[]) { m=this; return setLens.apply(this,args); };
      document.querySelector<HTMLButtonElement>('#side-body [data-lens="terrain"]')!.click();
    } finally { HexMap.prototype.setLens = setLens; }
    const hasBranch: boolean[] = [];
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    try {
      for (const scale of [19.9,20.1,38]) {
        let painted = false;
        CanvasRenderingContext2D.prototype.stroke = function(...args: any[]) {
          if (this.canvas === m.powerGrid.canvas && this.strokeStyle === '#287975') painted = true;
          return Reflect.apply(stroke,this,args);
        };
        m.go(119,264,scale/m.base); m.draw();
        hasBranch.push(painted);
      }
    } finally { CanvasRenderingContext2D.prototype.stroke = stroke; }
    const frame=m.powerGrid.frame, c=m.powerGrid.canvas.getContext('2d');
    const corridors=m.m.portals.network.corridors, u=corridors.units;
    const box=document.querySelector('#map')!.getBoundingClientRect();
    for (const [ox,oy,coords] of corridors.branches) {
      for (let n=0;n<coords.length;n+=4) {
        const [x,y,xx,yy]=coords.slice(n,n+4);
        const len=Math.hypot(x-xx,y-yy)/u;
        if (len<0.25 || len>=1) continue;
        const wx=(ox+(x+xx)/2)/u, wy=(oy+(y+yy)/2)/u;
        const [sx,sy]=m.screen(wx,wy), cell=m.cellAt(wx,wy);
        if (Math.abs(wx-119)>5 || Math.abs(wy-264)>4 || cell<0 || m.hitLabel([sx,sy]) ||
            document.elementFromPoint(box.x+sx,box.y+sy)!==document.querySelector('#map')) continue;
        const pixels=c.getImageData(Math.round(wx*frame.px-frame.left)-1,Math.round(wy*frame.px-frame.top)-1,3,3).data;
        let teal=false;
        for(let k=0;k<pixels.length;k+=4)
          if (Math.abs(pixels[k]-40)<12 && Math.abs(pixels[k+1]-121)<12 &&
              Math.abs(pixels[k+2]-117)<12 && pixels[k+3]>160) teal=true;
        if (teal) return {hasBranch,tile:m.m.val(cell,'col')+','+m.m.val(cell,'row'),position:() => {
          const [x,y] = m.screen(wx,wy);
          return {x,y};
        }};
      }
    }
    throw new Error('No visible short distribution mark in the Duarte print');
  });
  // Opening the inspector moves the map to the other side of the window.
  const position = () => mark.evaluate(p => p.position());
  const control = await mark.evaluate(p => ({hasBranch:p.hasBranch,tile:p.tile}));
  expect(control.hasBranch).toEqual([false,true,true]);
  await expect(page.locator('#grid-scale-note')).toContainText('shorter distribution branches shown');
  await page.locator('#map').click({position:await position()});
  await expect(page.locator('#sidebar')).toHaveAttribute('data-profile','hex');
  expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('tile')).toBe(control.tile);
  await page.locator('#utility-menu').click();
  await page.locator('[data-grid-filter="distribution"]').click();
  await page.locator('#utility-menu').click();
  await expect(page.locator('#grid-scale-note')).not.toContainText('shorter distribution');
  await expect(page.locator('#legend')).toContainText('Transmission');
  await page.locator('#map').click({position:await position()});
  await expect(page.locator('#sidebar')).toHaveAttribute('data-profile','hex');
  expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('tile')).toBe(control.tile);
});

test('a phone in landscape can zoom far enough to see the shorter distribution lines', async ({page}) => {
  await page.setViewportSize({width:844,height:390});
  await page.goto('/edison-atlas/#lens=terrain&x=119&y=264&z=58&layers=utility,grid,art&resources=&gridlayers=distribution');
  await expect(page.locator('#grid-scale-note')).toContainText('shorter distribution branches shown');
  await page.getByRole('button', {name:'Fit full territory', exact:true}).click();
  await expect(page.locator('#grid-scale-note')).toContainText('1 mile per pixel');
  const note = page.locator('#grid-scale-note');
  // Eight 1.7× button steps reach the maximum from the fit view.
  for (let i=0; i<8; i++)
    await page.getByRole('button', {name:'Zoom in', exact:true}).click();
  await expect(note).toContainText('shorter distribution branches shown');
});
