// Verified against the OpenAI model pages and deployment checklist, 2026-12-19.
// This application streams text through /v1/chat/completions and does not call tools.
export const DEFAULT_MODELS = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'];
export const MODEL_NAME_MAP = {
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6.2-sol': 'GPT-6.2 Sol'
};
const MODEL_KEYS = ['ai_chat_window_active_target', 'ai_chat_window_selected_model'];
export const MIGRATION_KEY = 'ai_chat_window_model_migration_v1';

export function parseModelTarget(value, provider = 'openai') {
  const text = String(value || '');
  const separator = text.indexOf('::');
  return separator < 0
    ? { provider, model: text }
    : { provider: text.slice(0, separator), model: text.slice(separator + 2) };
}

export function replacementModel(model) {
  // Exact former built-ins and their dated snapshots, including fine-tuned bases.
  const base = String(model || '').replace(/^ft:/, '').split(':')[0];
  if (/^gpt-(?:4o(?:-mini)?|4\.1(?:-mini)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(base)) return DEFAULT_MODELS[0];
  if (/^o4-mini(?:-\d{4}-\d{2}-\d{2})?$/.test(base)) return 'gpt-6.1-terra';
  if (/^o3-mini(?:-\d{4}-\d{2}-\d{2})?$/.test(base)) return 'gpt-6.2-sol';
  return '';
}

export function isChatCandidate(model) {
  if (typeof model !== 'string' || !model.trim() || replacementModel(model)) return false;
  // /models lists other endpoints too; do not offer those in this text-chat UI.
  // Fine-tune organization/name suffixes are opaque and do not describe capabilities.
  const base = model.replace(/^ft:/, '').split(':')[0];
  return !/(?:^|-)(?:audio|realtime|transcribe|tts|embedding|image|moderation|codex|deep-research|computer-use|search|pro)(?:-|$)/i.test(base);
}

export function discoveredChatModels(data) {
  if (!Array.isArray(data)) throw new Error('Model list did not contain a data array');
  return [...new Set(data.map(m => m?.id).filter(isChatCandidate)
    .filter(id => /^(?:gpt-|o\d|chatgpt-|ft:)/.test(id)))];
}

export function migrateModelSelections(storage, provider = 'openai') {
  const changes = [];
  for (const key of MODEL_KEYS) {
    const value = storage.getItem(key);
    if (!value) continue;
    const target = parseModelTarget(value, provider);
    const replacement = target.provider === 'openai' ? replacementModel(target.model) : '';
    if (replacement) {
      const next = `openai::${replacement}`;
      changes.push({ key, previous: value, next });
      storage.setItem(key, next);
    } else if (!value.includes('::')) {
      storage.setItem(key, `${target.provider}::${target.model}`);
    }
  }
  // Store only model identifiers for reversible migration; no credentials or drafts.
  if (changes.length && !storage.getItem(MIGRATION_KEY)) storage.setItem(MIGRATION_KEY, JSON.stringify(changes));
  return changes;
}

export function savedModel(storage, provider, currentProvider = 'openai') {
  for (const key of MODEL_KEYS) {
    const target = parseModelTarget(storage.getItem(key), currentProvider);
    if (target.provider === provider && target.model && (provider !== 'openai' || isChatCandidate(target.model))) return target.model;
  }
  return '';
}

export function chatRequest(model, messages) {
  const payload = { model, messages, stream: true };
  const base = model.replace(/^ft:/, '').split(':')[0];
  if (/^gpt-6(?:[.-]|$)/.test(base)) {
    const noReasoning = /^gpt-(?:6-luna|6\.1-terra)(?:-|$)/.test(base);
    payload.reasoning_effort = noReasoning ? 'none' : 'low';
    payload.max_completion_tokens = noReasoning ? 4096 : 8192;
    payload.messages = messages.map(m => m.role === 'system' ? { ...m, role: 'developer' } : m);
  }
  return payload;
}
