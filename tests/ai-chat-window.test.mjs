import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODELS, MIGRATION_KEY, replacementModel, discoveredChatModels,
  migrateModelSelections, savedModel, chatRequest
} from '../tool-src/tools/ai-chat-window-models.mjs';

function storage(values = {}) {
  const data = new Map(Object.entries(values));
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), data };
}

test('all six former built-ins and their snapshots recover to supported text-chat choices', () => {
  for (const model of ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini', 'o3-mini']) {
    for (const suffix of ['', '-2025-04-14']) assert.ok(DEFAULT_MODELS.includes(replacementModel(model + suffix)));
  }
  assert.equal(replacementModel('ft:gpt-4.1-mini-2025-04-14:personal:name'), 'gpt-6-luna');
  assert.equal(replacementModel('gpt-4o-audio-preview'), '');
  assert.equal(replacementModel('gpt-5.4-mini'), '');
});

test('migration changes model keys only, preserves originals once, and is idempotent', () => {
  const saved = storage({
    ai_chat_window_active_target: 'openai::gpt-4o-mini',
    ai_chat_window_selected_model: 'gpt-4.1-mini-2025-04-14',
    ai_chat_window_content: 'draft', ai_chat_window_system_history: '["my prompt"]',
    ai_chat_window_active_model_provider: 'all', ai_chat_window_local_api_style: 'openai'
  });
  const changes = migrateModelSelections(saved);
  assert.equal(changes.length, 2);
  assert.equal(saved.getItem('ai_chat_window_active_target'), 'openai::gpt-6-luna');
  assert.equal(saved.getItem('ai_chat_window_content'), 'draft');
  assert.equal(saved.getItem('ai_chat_window_system_history'), '["my prompt"]');
  assert.equal(saved.getItem('ai_chat_window_active_model_provider'), 'all');
  assert.equal(saved.getItem('ai_chat_window_local_api_style'), 'openai');
  const backup = saved.getItem(MIGRATION_KEY);
  assert.deepEqual(migrateModelSelections(saved), []);
  assert.equal(saved.getItem(MIGRATION_KEY), backup);
});

test('custom and local choices survive migration and discovery failure', () => {
  const custom = storage({ai_chat_window_active_target: 'openai::gpt-5.4-mini'});
  assert.deepEqual(migrateModelSelections(custom), []);
  assert.equal(savedModel(custom, 'openai'), 'gpt-5.4-mini');
  for (const value of ['ollama::gpt-4o-mini', 'gpt-4o-mini']) {
    const local = storage({ai_chat_window_active_target: value});
    assert.deepEqual(migrateModelSelections(local, 'ollama'), []);
    assert.equal(savedModel(local, 'ollama', 'ollama'), 'gpt-4o-mini');
  }
});

test('discovery excludes retired and non-chat endpoints and validates the data shape', () => {
  const ids = ['gpt-6-luna', 'gpt-6-luna', 'gpt-4o-mini', 'gpt-4.1', 'o4-mini',
    'gpt-image-2.6-sunburst', 'gpt-realtime-2.1', 'gpt-audio-1.5', 'omni-moderation',
    'text-embedding-3-small', 'gpt-5-pro', 'gpt-5.3-codex', 'gpt-5.4-mini'];
  assert.deepEqual(discoveredChatModels(ids.map(id => ({id}))), ['gpt-6-luna', 'gpt-5.4-mini']);
  assert.throws(() => discoveredChatModels({}), /data array/);
});

test('built-in request profiles preserve messages, bound reasoning, and omit temperature', () => {
  const messages = [{role:'system',content:'Be clear'}, {role:'user',content:'Hello'}];
  for (const model of DEFAULT_MODELS) {
    const request = chatRequest(model, messages);
    assert.equal(request.model, model);
    assert.equal(request.stream, true);
    assert.equal(request.messages[0].role, 'developer');
    assert.equal(request.reasoning_effort, model === 'gpt-6.2-sol' ? 'low' : 'none');
    assert.equal(request.max_completion_tokens, model === 'gpt-6.2-sol' ? 8192 : 4096);
    assert.equal('temperature' in request, false);
    assert.equal('max_tokens' in request, false);
  }
  assert.equal(messages[0].role, 'system');
  assert.deepEqual(chatRequest('my-custom-chat', messages), {model:'my-custom-chat',messages,stream:true});
});

test('custom fine-tune names do not change the base model chat capability', () => {
  for (const name of ['pro', 'search', 'image']) {
    const id = `ft:gpt-4.1-nano:personal:${name}`;
    const saved = storage({ai_chat_window_active_target:`openai::${id}`});
    assert.deepEqual(migrateModelSelections(saved), []);
    assert.equal(savedModel(saved, 'openai'), id);
    assert.deepEqual(discoveredChatModels([{id}]), [id]);
  }
  assert.deepEqual(discoveredChatModels([{id:'gpt-image-2'}, {id:'ft:gpt-audio-1.5:personal:chat'}]), []);
});
