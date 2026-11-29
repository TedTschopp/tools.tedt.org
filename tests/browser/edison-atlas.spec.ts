import {test, expect, type Page} from '@playwright/test';
import {routeHeaderAssets} from '../shared-header.mjs';

const printJob = /\/PrintingTools\/GPServer\/[^/]+\/execute$/;
const sourceQuery = /drpep\.sce\.com\/arcgis_server\/rest\/services\/Hosted\/[^/]+\/FeatureServer\/\d+\/query\?/;
const drawingOrigin = 'https://utility.arcgisonline.com';
const savedView = '/edison-atlas/#lens=terrain&x=123.411&y=269.659&z=60.000&layers=utility%2Cplaces%2Croads%2Cwater%2Cgrid%2Cart';

// Run the interactive tests without depending on the public rendering service.
// Each fixture is a transparent registration chart in the requested dimensions.
async function routePrints(page: Page) {
  const drawings = new Map<string, {width:number,height:number,distribution:boolean}>();
  const headers = {'Access-Control-Allow-Origin':'*'};
  await page.route(/drpep\.sce\.com\/arcgis_server\/rest\/services\/Hosted\/[^/]+\/FeatureServer\/\d+\?f=json$/,
    route=>route.fulfill({headers,json:{maxRecordCount:2000}}));
  await page.route(sourceQuery, route=>route.fulfill({headers,json:{count:32}}));
  await page.route(printJob, async route => {
    const params = new URLSearchParams(route.request().postData() ?? '');
    const map = JSON.parse(params.get('Web_Map_as_JSON')!);
    const [width,height] = map.exportOptions.outputSize;
    const url = drawingOrigin + '/test-edison-drawings/' + drawings.size + '.png';
    drawings.set(url,{width,height,distribution:map.operationalLayers[0].url.includes('Distribution_circuits')});
    await route.fulfill({headers,json:{messages:[], results:[{value:{url}}]}});
  });
  await page.route(drawingOrigin + '/test-edison-drawings/**', async route => {
    const image = drawings.get(route.request().url())!;
    const png = await page.evaluate(({width,height,distribution}) => {
      const c = document.createElement('canvas');
      c.width=width; c.height=height;
      const ctx=c.getContext('2d')!;
      ctx.fillStyle=distribution ? '#0000ff' : '#ffaa00';
      const step=distribution ? 31 : 83;
      for(let x=7;x<width;x+=step) ctx.fillRect(x,0,3,height);
      return c.toDataURL('image/png').split(',')[1];
    },image);
    await route.fulfill({headers,contentType:'image/png',body:Buffer.from(png,'base64')});
  });
}

test.beforeEach(async ({page}) => {
  await routeHeaderAssets(page);
  await routePrints(page);
});

async function routePaintProbe(page:Page) {
  return page.evaluateHandle(async()=>{
    const {HexMap}=await import(new URL('js/map.js',document.baseURI).href);
    const {drawGridLines}=await import(new URL('js/grid-network.js',document.baseURI).href);
    const draw=HexMap.prototype.draw;
    const map:any=await new Promise(resolve=>{
      HexMap.prototype.draw=function(...args:any[]){HexMap.prototype.draw=draw;draw.apply(this,args);resolve(this);};
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
    });
    function pixels(kind:string,grid:any) {
      const c=document.createElement('canvas').getContext('2d',{willReadFrequently:true})!;
      c.canvas.width=map.canvas.width;c.canvas.height=map.canvas.height;
      map.frame(c);drawGridLines(c,grid,new Set([kind]),map.viewport());
      return c.getImageData(0,0,c.canvas.width,c.canvas.height).data;
    }
    function inspect(kind:string) {
      const actual=pixels(kind,map.powerGrid), regional=pixels(kind,{...map.powerGrid,live:null});
      return {painted:actual.some((v,i)=>i%4===3&&v>0),regional:actual.every((v,i)=>v===regional[i])};
    }
    return {map,inspect};
  });
}

test('returning visitors load matching modules, hexes and route data even with stale cached files', async ({page}) => {
  const staleRequests: string[] = [];
  await page.route(/\/edison-atlas\/js\/(app|map)\.js$/, async route => {
    staleRequests.push(route.request().url());
    await route.fulfill({contentType:'application/javascript',body:'throw new Error("stale stable module");'});
  });
  await page.route(/\/edison-atlas\/style\.css$/, async route => {
    staleRequests.push(route.request().url());
    await route.fulfill({contentType:'text/css',body:'.grid-line { visibility: hidden }'});
  });
  await page.route(/\/edison-atlas\/data\/(atlas\.json|hexes\.bin|sce-portals\.json|grid-(?:transmission|distribution)(?:\.png|-lines\.json))$/, async route => {
    staleRequests.push(route.request().url());
    await route.fulfill({body:'old incompatible snapshot'});
  });
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008');
  await expect(page.locator('#loading')).toBeHidden();
  const modules = await page.evaluate(async () => {
    const imports = JSON.parse(document.querySelector('script[type="importmap"]')!.textContent!).imports;
    const datasets = JSON.parse(document.querySelector('#atlas-data-revisions')!.textContent!);
    const paths = [imports['./js/app.js'], imports['./js/map.js'], datasets['data/atlas.json'],
      datasets['data/hexes.bin'], datasets['data/sce-portals.json'],
      datasets['data/grid-transmission.png'], datasets['data/grid-distribution.png'],
      document.querySelector<HTMLLinkElement>('link[href^="style."]')!.getAttribute('href')!,
      datasets['data/grid-transmission-lines.json'], datasets['data/grid-distribution-lines.json']];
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
  expect(modules[5].url).toBe(`data/grid-transmission.${modules[5].digest}.png`);
  expect(modules[6].url).toBe(`data/grid-distribution.${modules[6].digest}.png`);
  expect(modules[7].url).toBe(`style.${modules[7].digest}.css`);
  expect(modules[8].url).toBe(`data/grid-transmission-lines.${modules[8].digest}.json`);
  expect(modules[9].url).toBe(`data/grid-distribution-lines.${modules[9].digest}.json`);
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
  await expect(legend).toContainText('original regional map images');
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
  await expect(legend.locator('#grid-scale-note')).toHaveText('SCE DRPEP · original routes on map');
  await expect(legend.locator('#grid-coverage-overlap')).toBeHidden();
  await expect(legend).toContainText('Transmission');
  await expect(legend).toContainText('Distribution');
  await page.getByRole('button', {name:'Fit full territory',exact:true}).click();
  await expect(legend.locator('#grid-scale-note')).toHaveText('SCE DRPEP · original regional map images');
});

test('the regional view overlays the exact source pixels in California Albers, including overlaps and gaps', async ({page}) => {
  await page.goto('/edison-atlas/');
  await expect(page.locator('#loading')).toBeHidden();
  const comparisons = await page.evaluate(async () => {
    const {loadGridImages, drawGridLines} = await import(new URL('js/grid-network.js',document.baseURI).href);
    const {assetUrl} = await import(new URL('js/assets.js', document.baseURI).href);
    const {network} = await (await fetch(assetUrl('data/sce-portals.json'))).json();
    const grid = await loadGridImages(network);
    const originals=Object.fromEntries(await Promise.all(Object.entries(network.layers).map(async ([kind,layer]:[string,any])=>{
      const image=new Image();image.src=assetUrl('data/'+layer.file);await image.decode();return [kind,image];
    })));
    const [x0,y0,x1,y1] = network.bounds, p = network.samplesPerMile;
    const make = () => {
      const canvas = document.createElement('canvas');
      canvas.width=(x1-x0)*p; canvas.height=(y1-y0)*p;
      return canvas.getContext('2d', {willReadFrequently:true})!;
    };
    const actual=make(), reference=make();
    const diffs=[];
    for (const filters of [[], ['transmission'], ['distribution'], ['distribution','transmission']]) {
      actual.resetTransform();
      actual.clearRect(0,0,actual.canvas.width,actual.canvas.height);
      reference.clearRect(0,0,reference.canvas.width,reference.canvas.height);
      for(const kind of filters) reference.drawImage(originals[kind],0,0);
      actual.setTransform(p,0,0,p,-x0*p,-y0*p);
      drawGridLines(actual,grid,new Set(filters),{x0,y0,x1,y1,s:p});
      const a=actual.getImageData(0,0,actual.canvas.width,actual.canvas.height).data;
      const b=reference.getImageData(0,0,reference.canvas.width,reference.canvas.height).data;
      let mismatch=0;
      for(let i=0;i<a.length;i++) if(a[i]!==b[i]) mismatch++;
      diffs.push(mismatch);
    }
    const decoded=Object.values(grid.images).every(image=>image instanceof ImageBitmap || image instanceof HTMLCanvasElement);
    return {projection:network.projection,p,diffs,decoded};
  });
  expect(comparisons).toEqual({projection:3310,p:8,diffs:[0,0,0,0],decoded:true});
});

test('the vector pen keeps its screen width and source gaps across close zoom levels and pixel ratios', async ({page}) => {
  await page.goto('/edison-atlas/');
  const rows = await page.evaluate(async () => {
    const {drawGridLines,gridScaleNote}=await import(new URL('js/grid-network.js',document.baseURI).href);
    // Two isolated strokes share a latitude and have a half-mile gap.
    const grid={bounds:[0,0,16,16],samplesPerMile:8,images:{},details:{distribution:{
      styles:[{color:'#0000ff',points:1.5}],tiles:[[44,64,84,64,[[0,[[[[44,64],[18,0]],[[66,64],[18,0]]]]]]]],
    }}};
    const rows=[];
    for(const dpr of [1,2]) for(const s of [16,46,110]){
      const c=document.createElement('canvas').getContext('2d')!;
      c.canvas.width=256*dpr; c.canvas.height=64*dpr;
      const x0=8-128/s, y0=8-32/s;
      c.setTransform(s*dpr,0,0,s*dpr,-x0*s*dpr,-y0*s*dpr);
      drawGridLines(c,grid,new Set(['distribution']),{s,x0,y0,x1:x0+256/s,y1:y0+64/s});
      const columnWidth=(wx:number)=>{
        const pixels=c.getImageData(Math.floor((wx-x0)*s*dpr),0,1,c.canvas.height).data;
        let alpha=0;
        for(let i=3;i<pixels.length;i+=4)alpha+=pixels[i]/255;
        return alpha/dpr;
      };
      rows.push([columnWidth(7.5),columnWidth(8),columnWidth(8.5)]);
    }
    return {rows,notes:[8,12,16].map(s=>gridScaleNote(s,grid))};
  });
  for(const [left,gap,right] of rows.rows){
    expect(left).toBeCloseTo(2,1);
    expect(gap).toBe(0);
    expect(right).toBeCloseTo(2,1);
  }
  expect(rows.notes).toEqual(['SCE DRPEP · original regional map images',
    'SCE DRPEP · regional images and vector lines','SCE DRPEP · regional vector lines · ⅛-mile precision']);
});

test('the shared Covina view shows individual lines and a click through one selects the underlying hex', async ({page}) => {
  await page.setViewportSize({width:1440,height:950});
  const sourceMaps:any[]=[];
  page.on('request', request => {
    if(printJob.test(request.url())) {
      const params=new URLSearchParams(request.postData()!);
      expect(params.get('Format')).toBe('PNG32');
      expect(params.get('Layout_Template')).toBe('MAP_ONLY');
      sourceMaps.push(JSON.parse(params.get('Web_Map_as_JSON')!));
    }
  });
  await page.goto(savedView);
  await expect(page.locator('#loading')).toBeHidden();
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
  expect(sourceMaps.map(map=>map.operationalLayers[0].url).sort()).toEqual([
    'https://drpep.sce.com/arcgis_server/rest/services/Hosted/Distribution_circuits/FeatureServer/0',
    'https://drpep.sce.com/arcgis_server/rest/services/Hosted/ICA_Layer/FeatureServer/19',
  ]);
  for(const map of sourceMaps) {
    expect(map.operationalLayers).toEqual([{url:expect.any(String), id:'routes',
      layerType:'ArcGISFeatureLayer',visibility:true,showLabels:false}]);
    expect(map.mapOptions.extent.spatialReference.wkid).toBe(3310);
    expect(map.mapOptions.background.color[3]).toBe(0);
    const {xmin,ymin,xmax,ymax}=map.mapOptions.extent;
    const [width,height]=map.exportOptions.outputSize;
    expect((xmax-xmin)/(ymax-ymin)).toBeCloseTo(width/height,6);
    expect((xmax+xmin)/(2*1609.344)).toBeCloseTo(123.411,1);
    expect(-(ymax+ymin)/(2*1609.344)).toBeCloseTo(269.659,1);
  }
  const mark = await page.evaluateHandle(async () => {
    const {HexMap} = await import(new URL('js/map.js',document.baseURI).href);
    const {drawGridLines} = await import(new URL('js/grid-network.js',document.baseURI).href);
    const draw = HexMap.prototype.draw;
    const m:any = await new Promise(resolve=>{
      HexMap.prototype.draw=function(...args:any[]){HexMap.prototype.draw=draw;draw.apply(this,args);resolve(this);};
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
    });
    m.go(123.411,269.659,60); m.draw();
    const el=m.overlay, box=el.getBoundingClientRect(), view=m.viewport();
    const c=document.createElement('canvas').getContext('2d',{willReadFrequently:true})!;
    c.canvas.width=m.canvas.width; c.canvas.height=m.canvas.height;
    m.frame(c,view);
    drawGridLines(c,m.powerGrid,new Set(['distribution']),view);
    const pixels=c.getImageData(0,0,c.canvas.width,c.canvas.height).data;
    const coverage=(data:Uint8ClampedArray)=>{
      let ink=0;
      for(let i=3;i<data.length;i+=4) if(data[i]>63) ink++;
      return ink/(data.length/4);
    };
    c.resetTransform(); c.clearRect(0,0,c.canvas.width,c.canvas.height); m.frame(c,view);
    drawGridLines(c,{...m.powerGrid,details:null,live:null},new Set(['distribution']),view);
    const detail=coverage(pixels), enlargedPrint=coverage(c.getImageData(0,0,c.canvas.width,c.canvas.height).data);
    for(let y=Math.ceil(m.h*.3);y<m.h*.7;y+=2) for(let x=Math.ceil(m.w*.3);x<m.w*.7;x+=2){
      const [wx,wy]=m.world(x,y,view), tile=m.cellAt(wx,wy);
      const pixel=(Math.floor(y*m.dpr)*c.canvas.width+Math.floor(x*m.dpr))*4;
      if(pixels[pixel+3]>190 && pixels[pixel+2]>pixels[pixel]+64 && tile>=0 && !m.hitLabel([x,y]) &&
         document.elementFromPoint(box.left+x,box.top+y)===el) {
        return {detail,enlargedPrint,tile:m.m.val(tile,'col')+','+m.m.val(tile,'row'),
          position:()=>{const [x,y]=m.screen(wx,wy);return {x,y};}};
      }
    }
    throw Error('No unobstructed visible distribution mark in the viewport');
  });
  const {tile,detail,enlargedPrint}=await mark.evaluate(v=>({tile:v.tile,detail:v.detail,enlargedPrint:v.enlargedPrint}));
  expect(enlargedPrint).toBeGreaterThan(.6);
  expect(detail).toBeGreaterThan(.01);
  expect(detail).toBeLessThan(.2);
  for (const enabled of [true,false]) {
    if(!enabled) {
      await page.locator('#utility-menu').click();
      await page.locator('[data-grid-filter="distribution"]').click();
      await page.locator('#utility-menu').click();
    }
    await page.locator('#map').click({position:await mark.evaluate(v=>v.position())});
    await expect(page.locator('#sidebar')).toHaveAttribute('data-profile','hex');
    expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('tile')).toBe(tile);
    await expect(page.locator('iframe[title="Live Southern California Edison DRPEP map"]')).toHaveCount(0);
  }
});

test('a failed live layer keeps its regional routes while the other layer and retry work independently', async ({page})=>{
  const requests:string[]=[];
  const failDistribution=async (route:import('@playwright/test').Route)=>{
    const map=JSON.parse(new URLSearchParams(route.request().postData()!).get('Web_Map_as_JSON')!);
    const distribution=map.operationalLayers[0].url.includes('Distribution');
    requests.push(distribution ? 'distribution' : 'transmission');
    if(distribution) await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{error:{code:503}}});
    else await route.fallback();
  };
  await page.route(printJob,failDistribution);
  await page.goto(savedView);
  const retry=page.getByRole('button',{name:'Retry SCE routes'});
  await expect(retry).toBeVisible();
  await expect(page.locator('#grid-scale-note')).toHaveText('SCE DRPEP · live distribution unavailable · showing regional vectors');
  const probe=await routePaintProbe(page);
  expect(await probe.evaluate(p=>p.inspect('transmission'))).toEqual({painted:true,regional:false});
  expect(await probe.evaluate(p=>p.inspect('distribution'))).toEqual({painted:true,regional:true});
  expect(requests.sort()).toEqual(['distribution','transmission']);
  await page.unroute(printJob,failDistribution);
  const retried:string[]=[];
  page.on('request',req=>{if(printJob.test(req.url())) retried.push(req.postData()!);});
  await retry.click();
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
  await expect(retry).toBeHidden();
  expect(retried).toHaveLength(1);
  expect(decodeURIComponent(retried[0])).toContain('Distribution_circuits/FeatureServer/0');
});

test('zoom keeps the regional lines visible while a covering live request finishes and refines', async ({page})=>{
  const requests:string[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve);
  await page.route(printJob,async route=>{
    requests.push(route.request().postData()!);
    await gate;
    await route.fallback();
  });
  await page.goto(savedView.replace('z=60.000','z=8.000'));
  await expect(page.locator('#loading')).toBeHidden();
  const probe=await routePaintProbe(page);
  const zoom=page.getByRole('button',{name:'Zoom in',exact:true}), note=page.locator('#grid-scale-note');
  try {
    await zoom.click();
    await expect(note).toContainText('showing regional vectors');
    await expect.poll(()=>requests.length).toBe(2);
    const signals=await probe.evaluateHandle(p=>['transmission','distribution'].map(k=>p.map.powerGrid.live.layers[k].controller.signal));
    for (let i=0;i<2;i++) {
      await zoom.click();
      for(const kind of ['transmission','distribution'])
        expect(await probe.evaluate((p,k)=>p.inspect(k),kind)).toEqual({painted:true,regional:true});
    }
    expect(await signals.evaluate(s=>s.every(signal=>!signal.aborted))).toBe(true);
  } finally {release();}
  await expect(note).toContainText('original routes on map');
  expect(requests).toHaveLength(4);
  for(const kind of ['transmission','distribution'])
    expect(await probe.evaluate((p,k)=>p.inspect(k),kind)).toEqual({painted:true,regional:false});
});

test('a tighter view retries a failed live layer even at the same drawing resolution', async ({page})=>{
  const densities:number[]=[];
  await page.route(printJob,async route=>{
    const spec=JSON.parse(new URLSearchParams(route.request().postData()!).get('Web_Map_as_JSON')!);
    if(spec.operationalLayers[0].url.includes('Distribution')) {
      const e=spec.mapOptions.extent;
      densities.push(spec.exportOptions.outputSize[0]*1609.344/(e.xmax-e.xmin));
      if(densities.length===1) {
        await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{error:{code:503}}});
        return;
      }
    }
    await route.fallback();
  });
  await page.goto(savedView.replace('z=60.000','z=40.000'));
  const note=page.locator('#grid-scale-note');
  await expect(note).toContainText('distribution unavailable');
  await page.getByRole('button',{name:'Zoom in',exact:true}).click();
  await expect(note).toContainText('original routes on map');
  expect(densities).toHaveLength(2);
  expect(densities[0]).toBeCloseTo(densities[1],5);
});

test('partial live drawings preserve source gaps and use regional coverage only outside their extent', async ({page})=>{
  await page.goto('/edison-atlas/');
  const result=await page.evaluate(async()=>{
    const {drawGridLines}=await import(new URL('js/grid-network.js',document.baseURI).href);
    const make=(width:number,height:number)=>{
      const c=document.createElement('canvas');c.width=width;c.height=height;
      return c.getContext('2d',{willReadFrequently:true})!;
    };
    const regional=make(160,80), live=make(60,80), output=make(160,80);
    regional.fillStyle='#204080';regional.fillRect(0,35,160,10);
    live.fillStyle='#ff4000';live.fillRect(10,35,10,10);
    const layer:any={sheet:{bounds:[4,0,10,8],image:live.canvas}};
    const grid={bounds:[0,0,16,8],samplesPerMile:10,images:{distribution:regional.canvas},
      live:{active:true,accepts:()=>true,layers:{distribution:layer}}};
    const view={x0:0,y0:0,x1:16,y1:8,s:10};
    const render=()=>{
      output.resetTransform();output.clearRect(0,0,160,80);output.scale(10,10);
      drawGridLines(output,grid,new Set(['distribution']),view);
      return [25,55,75,125].map(x=>Array.from(output.getImageData(x,40,1,1).data));
    };
    const partial=render();
    layer.sheet={bounds:[0,0,16,8],image:make(160,80).canvas};
    const confirmedEmpty=render();
    layer.sheet=null;
    return {partial,confirmedEmpty,firstFrame:render()};
  });
  const regional=[32,64,128,255],live=[255,64,0,255],clear=[0,0,0,0];
  expect(result.partial).toEqual([regional,live,clear,regional]);
  expect(result.confirmedEmpty).toEqual([clear,clear,clear,clear]);
  expect(result.firstFrame).toEqual([regional,regional,regional,regional]);
});

test('dense views keep complete regional vectors until the closer view fits the source limit', async ({page})=>{
  let dense=true;
  await page.route(sourceQuery, async route=>{
    const url=new URL(route.request().url());
    expect(url.searchParams.get('returnGeometry')).toBe('false');
    expect(url.searchParams.get('returnCountOnly')).toBe('true');
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{count:
      dense && url.pathname.includes('Distribution_circuits') ? 2001 : 32}});
  });
  await page.goto(savedView.replace('z=60.000','z=30.000'));
  await expect(page.locator('#grid-scale-note')).toContainText('regional distribution vectors');
  await expect(page.locator('#grid-retry')).toBeHidden();
  dense=false;
  await page.getByRole('button',{name:'Zoom in',exact:true}).click();
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
});

test('the shared vector view draws SCE paths directly and keeps its selection while switching detail', async ({page})=>{
  let jobs=0;
  page.on('request',r=>{if(printJob.test(r.url()))jobs++;});
  await page.goto(savedView+'&routes=vectors');
  await expect(page.locator('#grid-scale-note')).toHaveText('SCE DRPEP · regional vector lines · ⅛-mile precision');
  await page.locator('#utility-menu').click();
  const detail=page.getByLabel('Routes at close zoom');
  await expect(detail).toHaveValue('vectors');
  await page.locator('#utility-menu').click();
  const map=page.locator('#map');
  await map.click({position:{x:471,y:293}});
  await expect(page.locator('#sidebar')).toHaveAttribute('data-profile','hex');
  const tile=new URLSearchParams(new URL(page.url()).hash.slice(1)).get('tile');
  expect(tile).toBeTruthy();
  expect(jobs).toBe(0);
  await page.locator('#utility-menu').click();
  await detail.selectOption('live');
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
  await expect(page).not.toHaveURL(/routes=vectors/);
  expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('tile')).toBe(tile);
  await detail.selectOption('vectors');
  await expect(page).toHaveURL(/routes=vectors/);
  await page.reload();
  await expect(page.locator('#grid-scale-note')).toContainText('⅛-mile precision');
  await expect(page.locator('#sidebar')).toHaveAttribute('data-profile','hex');
  await expect(page.locator('iframe[title="Live Southern California Edison DRPEP map"]')).toHaveCount(0);
});

test('the original DRPEP viewer keeps the center and offers the published visibility scale of each network', async ({page}) => {
  await page.setViewportSize({width:1440,height:950});
  await page.route('https://drpep.sce.com/drpep/**',route=>route.fulfill({
    contentType:'text/html',body:'<main>SCE test viewer</main>',
  }));
  await page.goto('/edison-atlas/#lens=terrain&x=123.411&y=269.659&z=60.000&layers=utility,grid&gridlayers=transmission,distribution');
  await expect(page.locator('#loading')).toBeHidden();
  await page.getByRole('button',{name:'View SCE’s original map'}).click();
  const frame=page.locator('iframe[title="Live Southern California Edison DRPEP map"]');
  await expect(frame.contentFrame().getByText('SCE test viewer')).toBeVisible();
  const url=new URL((await frame.getAttribute('src'))!);
  expect(url.origin).toBe('https://drpep.sce.com');
  const [camera,layers]=url.hash.replace('#widget_6=viewpoint:','').split(',layer_visibility:');
  const view=JSON.parse(decodeURIComponent(camera));
  expect(view.targetGeometry.spatialReference.wkid).toBe(3310);
  expect(view.targetGeometry.x/1609.344).toBeCloseTo(123.411,3);
  expect(-view.targetGeometry.y/1609.344).toBeCloseTo(269.659,3);
  expect(view.scale).toBe(38000);
  expect(JSON.parse(decodeURIComponent(layers))['widget_6-dataSource_2']).toEqual({
    'widget_6-dataSource_2-transmissionCircuits':true,'widget_6-dataSource_2-distributionCircuits':true,
  });
  await page.getByRole('button',{name:'Transmission overview'}).click();
  await expect(page.getByRole('button',{name:'Transmission overview'})).toHaveAttribute('aria-pressed','true');
  const next=new URL((await frame.getAttribute('src'))!);
  const other=JSON.parse(decodeURIComponent(next.hash.replace('#widget_6=viewpoint:','').split(',layer_visibility:')[0]));
  expect(other.targetGeometry).toEqual(view.targetGeometry);
  expect(other.scale).toBe(330000);
  await page.getByRole('button',{name:'Close dialog'}).click();
  await expect(frame).toHaveCount(0);
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
});

test('Duarte banners and utility symbols retain their map positions through a drag and off-center wheel zoom', async ({page}) => {
  await page.setViewportSize({width:1340,height:880});
  await page.goto('/edison-atlas/#lens=terrain&x=120.131&y=265.228&z=23.008');
  await expect(page.locator('#loading')).toBeHidden();
  const control=await page.evaluateHandle(async()=>{
    const {HexMap}=await import(new URL('js/map.js',document.baseURI).href);
    const draw=HexMap.prototype.draw;
    const m:any=await new Promise(resolve=>{
      HexMap.prototype.draw=function(...args:any[]){HexMap.prototype.draw=draw;draw.apply(this,args);resolve(this);};
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
    });
    m.draw();
    const hits=()=>m.labels.filter((l:any)=>['place','utility','substation'].includes(l.kind)&&!l.symbol);
    const saved=hits().map((l:any)=>({kind:l.kind,p:l.p,assetKind:l.assetKind,world:m.world((l.x0+l.x1)/2,(l.y0+l.y1)/2)}));
    return { check:()=>{
      let places=0, utilities=0, error=0;
      for(const l of hits()){
        const old=saved.find((o:any)=>o.kind===l.kind&&o.p===l.p&&o.assetKind===l.assetKind);
        if(!old)continue;
        const [x,y]=m.screen(...old.world);
        error=Math.max(error,Math.hypot((l.x0+l.x1)/2-x,(l.y0+l.y1)/2-y));
        if(l.kind==='place')places++;else utilities++;
      }
      return {places,utilities,error};
    }, map:m };
  });
  const rect=(await page.locator('#map').boundingBox())!;
  const x=rect.x+rect.width*.46,y=rect.y+rect.height*.47;
  await page.mouse.move(x,y); await page.mouse.down();
  for(const dx of [13,37,71,111]){
    await page.mouse.move(x+dx,y+dx*.22);
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    const q=await control.evaluate(c=>c.check());
    expect(q.places).toBeGreaterThan(0); expect(q.utilities).toBeGreaterThan(0);
    expect(q.error).toBeLessThan(.02);
  }
  await page.mouse.up();
  const wheel=await control.evaluate(async c=>{
    const m=c.map, anchor=[m.w*.33,m.h*.64], world=m.world(...anchor);
    m.zoom(1.24,...anchor);
    await new Promise(requestAnimationFrame);
    const [x,y]=m.screen(...world);
    return {layout:c.check(),focus:Math.hypot(x-anchor[0],y-anchor[1]),dpr:m.dpr};
  });
  expect(wheel.layout.error).toBeLessThan(.02);
  expect(wheel.focus).toBeLessThan(1.8/wheel.dpr);
});

test('distribution changes from the regional print to thin lines on a landscape phone', async ({page}) => {
  await page.setViewportSize({width:844,height:390});
  await page.goto('/edison-atlas/#lens=terrain&x=119&y=264&z=58&layers=utility,grid,art&resources=&gridlayers=distribution');
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
  const sharedZoom=()=>Number(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('z') ?? 1);
  await page.getByRole('button',{name:'Fit full territory',exact:true}).click();
  await expect.poll(sharedZoom).toBe(1);
  await expect(page.locator('#grid-scale-note')).toContainText('original regional map images');
  for(let i=0;i<8;i++) await page.getByRole('button',{name:'Zoom in',exact:true}).click();
  await expect(page.locator('#grid-scale-note')).toContainText('original routes on map');
  await expect.poll(sharedZoom).toBe(60);
});

test('terrain and a registered overlay land on the same device pixels across a cache edge and zoom refinement', async ({page})=>{
  await page.goto('/edison-atlas/#lens=terrain&x=120&y=264&z=23&layers=utility,grid&resources=&gridlayers=distribution');
  await expect(page.locator('#loading')).toBeHidden();
  const measured=await page.evaluate(async()=>{
    const {HexMap}=await import(new URL('js/map.js',document.baseURI).href);
    const draw=HexMap.prototype.draw;
    const m:any=await new Promise(resolve=>{
      HexMap.prototype.draw=function(...args:any[]){HexMap.prototype.draw=draw;draw.apply(this,args);resolve(this);};
      document.querySelector('#map')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
    });
    const frame=()=>new Promise(requestAnimationFrame);
    const controls=[[118,263],[120,265],[122,264]], p=12, west=100, north=244;
    // The two calibrations share a world-coordinate edge. Paint the west half
    // into terrain and the east half into an independent transparent image.
    const testImage=document.createElement('canvas');
    testImage.width=testImage.height=40*p;
    const grid=testImage.getContext('2d')!;
    grid.fillStyle='#ff0000';
    for(const [x,y] of controls) grid.fillRect((x-west)*p,(y-north)*p-2,4,4);
    m.powerGrid={images:{distribution:testImage},bounds:[west,north,west+40,north+40]};
    m.paintLandscape=(ink:CanvasRenderingContext2D,v:any)=>{
      ink.resetTransform();ink.fillStyle='#ffffff';ink.fillRect(0,0,ink.canvas.width,ink.canvas.height);
      const k=v.s*v.dpr;
      ink.setTransform(k,0,0,k,-v.x0*k,-v.y0*k);ink.fillStyle='#00ff00';
      for(const [x,y] of controls) ink.fillRect(x-4/p,y-2/p,4/p,4/p);
    };
    m.landscape=m.zoomPreview=null;
    m.draw();
    const measurements:number[]=[];
    const measure=()=>{
      for(const [x,y] of controls) for(const red of [false,true]){
        const pos=m.screen(x+(red?2:-2)/p,y);
        const cx=pos[0]*m.dpr,cy=pos[1]*m.dpr;
        const size=Math.ceil(m.scale*m.dpr*.45), left=Math.round(cx-size),top=Math.round(cy-size);
        const pixels=m.ctx.getImageData(left,top,size*2,size*2).data;
        let count=0,sx=0,sy=0;
        for(let row=0;row<2*size;row++) for(let col=0;col<2*size;col++){
          const at=(row*2*size+col)*4;
          if(pixels[at+(red?0:1)]>210 && pixels[at+(red?1:0)]<105 && pixels[at+2]<105){
            count++;sx+=left+col+.5;sy+=top+row+.5;
          }
        }
        if(!count)throw Error('A registration control disappeared during interaction');
        measurements.push(Math.hypot(sx/count-cx,sy/count-cy));
      }
    };
    measure();
    m.go(m.x+.37/m.scale,m.y-.64/m.scale,m.z);await frame();measure();
    m.go(m.x+188/m.scale,m.y+39/m.scale,m.z);await frame();measure();
    m.zoom(1.24,m.w*.35,m.h*.66);await frame();measure();
    m.zoom(.69,m.w*.70,m.h*.30);await frame();measure();
    for(let i=0;i<150 && m.landscape.s!==m.scale;i++)await frame();
    measure();
    return {count:measurements.length,maxDevicePixels:Math.max(...measurements),settled:m.landscape.s===m.scale};
  });
  expect(measured.count).toBe(36);
  expect(measured.settled).toBe(true);
  expect(measured.maxDevicePixels).toBeLessThan(1.65);
});

test('wave tiles have a fixed geographic period through a zoom and a partial terrain repaint',async({page})=>{
  await page.goto('/edison-atlas/');
  await expect(page.locator('#loading')).toBeHidden();
  const result=await page.evaluate(async()=>{
    const {drawOceanTexture}=await import(new URL('js/usaciv/render/art/water.js',document.baseURI).href);
    const ink=document.createElement('canvas').getContext('2d')!, transforms:number[][]=[];
    const original=CanvasPattern.prototype.setTransform;
    try {
      CanvasPattern.prototype.setTransform=function(t:DOMMatrix2DInit={}){
        transforms.push([t.a!,t.d!,t.e!,t.f!]);return original.call(this,t);
      };
      for(const [s,x0,y0] of [[10,109,262],[19.2,114.3,261.5],[19.2,123.4,266.1],[33,117.6,263.25]]) {
        const start=transforms.length,dpr=2;
        drawOceanTexture(ink,{s,dpr,x0,y0},{Rpx:s*.577,patternScale:12});
        for(const t of transforms.slice(start)){
          t[0]/=s;t[1]/=s;t[2]+=x0*s*dpr;t[3]+=y0*s*dpr;
        }
      }
      return transforms;
    }finally{CanvasPattern.prototype.setTransform=original;}
  });
  expect(result).toHaveLength(8);
  for (const [x,y,ox,oy] of result) {
    expect(x).toBeCloseTo(1/12);expect(y).toBeCloseTo(1/12);
    expect(ox).toBeCloseTo(0);expect(oy).toBeCloseTo(0);
  }
});


test('the grid keeps a decoded copy when the browser bitmap decoder is unavailable',async({page})=>{
  await page.goto('/edison-atlas/');
  await expect(page.locator('#loading')).toBeHidden();
  const sizes=await page.evaluate(async()=>{
    const {loadGridImages}=await import(new URL('js/grid-network.js',document.baseURI).href);
    const {assetUrl}=await import(new URL('js/assets.js',document.baseURI).href);
    const {network}=await (await fetch(assetUrl('data/sce-portals.json'))).json();
    const decode=window.createImageBitmap;
    try {
      window.createImageBitmap=async()=>{throw new Error('Bitmap decoder unavailable');};
      const grid=await loadGridImages(network);
      return Object.values(grid.images).map((img:any)=>[img instanceof HTMLCanvasElement,img.width,img.height]);
    } finally {window.createImageBitmap=decode;}
  });
  expect(sizes).toEqual([[true,3000,2888],[true,3000,2888]]);
});
