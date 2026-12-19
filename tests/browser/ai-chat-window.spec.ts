import { test, expect, Page } from '@playwright/test';

const defaults = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'];
const prefix = 'ai_chat_window_';
const saved = {
  [prefix + 'api_keys']: JSON.stringify({openai:'synthetic-test-placeholder'}),
  [prefix + 'content']: 'Keep this draft',
  [prefix + 'system_history']: JSON.stringify(['Be precise', 'Earlier prompt']),
  [prefix + 'active_model_provider']: 'all',
  [prefix + 'local_api_style']: 'openai',
  [prefix + 'ollama_base_url']: 'http://localhost:11434'
};

type MockState = { discoveryStatus?: number; discoveryData?: unknown; discoveryAbort?: boolean; chatStatus?: number; stream?: string; requests: any[] };
const stream = (finish = 'stop', delta: object = {content:'A mocked reply'}) =>
  `data: ${JSON.stringify({choices:[{delta,finish_reason:null}]})}\n\ndata: ${JSON.stringify({choices:[{delta:{},finish_reason:finish}]})}\n\ndata: [DONE]\n\n`;

async function mockCalls(page: Page, initial: Record<string, string> = {}, options: Partial<MockState> = {}) {
  const state: MockState = {requests:[], ...options};
  await page.addInitScript(data => {
    if (sessionStorage.getItem('chat-test-seeded')) return;
    for (const [key, value] of Object.entries(data)) localStorage.setItem(key, value);
    sessionStorage.setItem('chat-test-seeded', 'true');
  }, initial);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname === 'api.openai.com') {
      if (url.pathname === '/v1/models') {
        if (state.discoveryAbort) return route.abort('failed');
        return route.fulfill({status:state.discoveryStatus || 200, contentType:'application/json', body:JSON.stringify({data:state.discoveryData ?? [...defaults, 'gpt-image-2', 'gpt-realtime-2.1', 'o4-mini', 'gpt-4o-mini'].map(id=>({id}))})});
      }
      expect(url.pathname).toBe('/v1/chat/completions');
      state.requests.push(route.request().postDataJSON());
      return route.fulfill({status:state.chatStatus || 200, contentType:state.chatStatus ? 'application/json' : 'text/event-stream', body:state.chatStatus ? '{"error":{"message":"Mocked API error"}}' : state.stream ?? stream()});
    }
    if (url.hostname === 'localhost' && url.pathname === '/api/tags') {
      return route.fulfill({contentType:'application/json',body:JSON.stringify({models:[{name:'gpt-4o-mini'}]})});
    }
    if (url.hostname === 'localhost' && url.pathname === '/api/chat') {
      state.requests.push(route.request().postDataJSON());
      return route.fulfill({contentType:'application/x-ndjson',body:state.stream ?? JSON.stringify({message:{content:'A mocked reply'},done:true})});
    }
    if (url.hostname === 'localhost' && url.pathname === '/v1/models') {
      return route.fulfill({contentType:'application/json',body:JSON.stringify({data:[{id:'gpt-4o-mini'}]})});
    }
    if (url.hostname === 'localhost' && url.pathname === '/v1/chat/completions') {
      state.requests.push(route.request().postDataJSON());
      return route.fulfill({contentType:'text/event-stream',body:stream()});
    }
    if (url.hostname === 'esm.run') return route.fulfill({contentType:'text/javascript',body:'export const marked = {parse: text => text};'});
    return route.fulfill({body:'',contentType:url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript'});
  });
  return state;
}

test('fresh profile adds a key through the UI and submits the Luna default', async ({page}) => {
  const state = await mockCalls(page);
  await page.goto('/ai-chat-window.html');
  page.once('dialog', dialog => dialog.accept('synthetic-test-placeholder'));
  await page.locator('[data-action="edit-key"][data-provider="openai"]').click();
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
  await expect(page.locator('#modelSelect option')).toHaveCount(3);
  await page.locator('#systemPrompt').fill('Be clear');
  await page.locator('#contentPrompt').fill('A public test prompt');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#outputBox')).toHaveText('A mocked reply');
  await expect(page.locator('#topStatus')).toHaveText('Completed.');
  expect(state.requests).toEqual([{model:'gpt-6-luna',messages:[{role:'developer',content:'Be clear'},{role:'user',content:'A public test prompt'}],stream:true,reasoning_effort:'none',max_completion_tokens:4096}]);
});

for (const [key, value] of [
  [prefix + 'active_target', 'openai::gpt-4o-mini'],
  [prefix + 'selected_model', 'gpt-4.1-mini-2025-04-14'],
  ['openai_prompt_selected_model', 'gpt-4o']
]) test(`existing saved selection migrates: ${value}`, async ({page}) => {
  await mockCalls(page, {...saved, [key]:value});
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
  await expect(page.locator('#modelMigrationNotice')).toContainText('updated');
  await expect(page.locator('#contentPrompt')).toHaveValue('Keep this draft');
  await expect(page.locator('#systemPrompt')).toHaveValue('Be precise');
  await expect(page.locator('#activeModelProviderSelect')).toHaveValue('all');
  const settings = await page.evaluate(() => ({
    history:localStorage.getItem('ai_chat_window_system_history'),
    style:localStorage.getItem('ai_chat_window_local_api_style'),
    backup:localStorage.getItem('ai_chat_window_model_migration_v1')
  }));
  expect(settings.history).toBe(saved[prefix + 'system_history']);
  expect(settings.style).toBe('openai');
  expect(settings.backup).toContain(value);
});

test('valid custom selection survives discovery omission and submits that exact model', async ({page}) => {
  const state = await mockCalls(page, {...saved,[prefix+'active_target']:'openai::gpt-5.4-mini',[prefix+'selected_model']:'gpt-4o-mini'});
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-5.4-mini');
  await expect(page.locator('#modelMigrationNotice')).toBeHidden();
  await page.locator('#submitBtn').click();
  await expect(page.locator('#statusLine')).toHaveText('Done');
  expect(state.requests[0].model).toBe('gpt-5.4-mini');
  expect(state.requests[0].messages[0].role).toBe('system');
});

for (const options of [{discoveryStatus:401}, {discoveryStatus:500}, {discoveryAbort:true}, {discoveryData:{invalid:true}}]) {
  test(`discovery failure retains saved choices: ${JSON.stringify(options)}`, async ({page}) => {
    const state = await mockCalls(page, {...saved,[prefix+'active_target']:'openai::gpt-5.4-mini'}, options);
    await page.goto('/ai-chat-window.html');
    await expect(page.locator('#statusLine')).toContainText('using built-in and saved choices');
    await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-5.4-mini');
    await expect(page.locator('#modelSelect option')).toHaveCount(4);
    await expect(page.locator('#contentPrompt')).toHaveValue('Keep this draft');
    await page.locator('#submitBtn').click();
    await expect(page.locator('#outputBox')).toHaveText('A mocked reply');
    expect(state.requests[0].model).toBe('gpt-5.4-mini');
  });
}

for (const status of [400,401,403,429,500]) test(`API ${status} preserves the draft and unlocks submit`, async ({page}) => {
  await mockCalls(page, saved, {chatStatus:status});
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#errorMsg')).toContainText(`OpenAI API error ${status}`);
  await expect(page.locator('#submitBtn')).toBeEnabled();
  await expect(page.locator('#contentPrompt')).toHaveValue('Keep this draft');
  expect(await page.evaluate(()=>localStorage.getItem('ai_chat_window_content'))).toBe('Keep this draft');
});

for (const [model, effort, budget] of [['gpt-6.1-terra','none',4096],['gpt-6.2-sol','low',8192]]) {
  test(`built-in ${model} uses the text-chat request profile`, async ({page}) => {
    const state = await mockCalls(page, saved);
    await page.goto('/ai-chat-window.html');
    await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
    await page.locator('#modelSelect').selectOption('openai::'+model);
    await page.locator('#submitBtn').click();
    await expect(page.locator('#statusLine')).toHaveText('Done');
    expect(state.requests[0]).toMatchObject({model,reasoning_effort:effort,max_completion_tokens:budget});
    expect(state.requests[0]).not.toHaveProperty('temperature');
  });
}

for (const [body, message] of [[stream('length'),'token limit'],[stream('stop',{refusal:'No'}),'declined'],['data: {"error":{"message":"Mock stream error"}}\n\n','Mock stream error']]) {
  test(`stream reports ${message}`, async ({page}) => {
    await mockCalls(page, saved, {stream:body});
    await page.goto('/ai-chat-window.html');
    await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
    await page.locator('#submitBtn').click();
    await expect(page.locator('#errorMsg')).toContainText(message);
    await expect(page.locator('#submitBtn')).toBeEnabled();
  });
}

test('local provider preserves its same-named model and OpenAI-compatible request', async ({page}) => {
  const state = await mockCalls(page, {...saved,
    [prefix+'api_keys']:JSON.stringify({ollama:'synthetic-local-placeholder'}),
    [prefix+'provider']:'ollama', [prefix+'ollama_enabled']:'true',
    [prefix+'active_target']:'ollama::gpt-4o-mini'
  });
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('ollama::gpt-4o-mini');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#statusLine')).toHaveText('Done');
  expect(state.requests[0]).toMatchObject({model:'gpt-4o-mini',stream:true});
  expect(state.requests[0]).not.toHaveProperty('reasoning_effort');
});

// Rebuild saved options synchronously, before discovery returns or times out.
test('custom choice works while discovery is pending and survives reload', async ({page}) => {
  const state = await mockCalls(page, {...saved,[prefix+'active_target']:'openai::gpt-5.4-mini'});
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('https://api.openai.com/v1/models', async route => {
    await hold;
    await route.fulfill({contentType:'application/json',body:JSON.stringify({data:defaults.map(id=>({id}))})});
  });
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-5.4-mini');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#statusLine')).toHaveText('Done');
  expect(state.requests[0].model).toBe('gpt-5.4-mini');
  release();
  await page.locator('#modelSelect').selectOption('openai::gpt-6.1-terra');
  await page.reload();
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6.1-terra');
  await expect(page.locator('#contentPrompt')).toHaveValue('Keep this draft');
});


test('review: fine-tune display names preserve the selected custom ID', async ({page}) => {
  const model = 'ft:gpt-4.1-nano:personal:pro';
  const state = await mockCalls(page, {...saved,[prefix+'active_target']:'openai::'+model});
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::'+model);
  await page.locator('#submitBtn').click();
  await expect(page.locator('#statusLine')).toHaveText('Done');
  expect(state.requests[0].model).toBe(model);
});

const partial = `data: ${JSON.stringify({choices:[{delta:{content:'Partial reply'},finish_reason:null}]})}\n\n`;
for (const [index, [body, message]] of [
  [partial, 'before completion'],
  [partial + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}', 'token limit'],
  ['data: {"error":{"message":"Final frame failed"}}', 'Final frame failed'],
  ['data: {bad-json}\n\n' + stream(), 'Invalid JSON'],
  ['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', 'No text content'],
  ['', 'before completion']
].entries()) test(`review: incomplete stream ${index} reports ${message}`, async ({page}) => {
  await mockCalls(page, saved, {stream:body});
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#errorMsg')).toContainText(message, {timeout:3000});
  await expect(page.locator('#topStatus')).toContainText('Request failed');
  await expect(page.locator('#submitBtn')).toBeEnabled();
  if (body.startsWith(partial)) await expect(page.locator('#outputBox')).toHaveText('Partial reply');
});

test('review: a complete final stream frame needs no trailing newline', async ({page}) => {
  await mockCalls(page, saved, {stream:partial + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}'});
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('openai::gpt-6-luna');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#topStatus')).toHaveText('Completed.');
  await expect(page.locator('#outputBox')).toHaveText('Partial reply');
});


test('review: native Ollama completion without a trailing newline still works', async ({page}) => {
  const state = await mockCalls(page, {...saved,
    [prefix+'api_keys']:JSON.stringify({ollama:'synthetic-local-placeholder'}),
    [prefix+'provider']:'ollama', [prefix+'ollama_enabled']:'true',
    [prefix+'local_api_style']:'ollama', [prefix+'active_target']:'ollama::gpt-4o-mini'
  });
  await page.goto('/ai-chat-window.html');
  await expect(page.locator('#modelSelect')).toHaveValue('ollama::gpt-4o-mini');
  await page.locator('#submitBtn').click();
  await expect(page.locator('#topStatus')).toHaveText('Completed.');
  await expect(page.locator('#outputBox')).toHaveText('A mocked reply');
  expect(state.requests[0].model).toBe('gpt-4o-mini');
});
