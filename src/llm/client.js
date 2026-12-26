// One place that knows how to talk to each supported model API, so the clause reasoner and the officer chat behave the same.
//   anthropic  direct Anthropic Messages API (x-api-key)
//   openai     any OpenAI-compatible chat-completions endpoint (Bearer key)
//   bedrock    Amazon Bedrock Runtime "Converse" API with a Bedrock API key (Bearer). Used for in-country India inference.
//
// Bedrock residency guard: a model id with a geography prefix other than "in." (for example "global.", "apac.", "us.", "eu.")
// can be served from outside India, so it is refused. Use an "in." India inference profile (Mumbai/Hyderabad only),
// or a plain model id that is available in-region in ap-south-1.

const BEDROCK_HOST = /^bedrock-runtime\.ap-south-[12]\.amazonaws\.com$/i;
const GEO_PREFIX = /^(global|apac|ap|us|eu|jp|au|ca|sa|me|af|us-gov)\./i;

export function checkBedrock(endpoint, model) {
  let host; try { host = new URL(endpoint).hostname; } catch { return 'bad_endpoint'; }
  if (!BEDROCK_HOST.test(host)) return 'bedrock_endpoint_must_be_india_region'; // ap-south-1 (Mumbai) or ap-south-2 (Hyderabad)
  if (GEO_PREFIX.test(model)) return 'bedrock_model_profile_not_india_only';
  return null;
}

// -> { url, headers, body (string) }
export function buildRequest(cfg, { system, messages, maxTokens = 1000 }) {
  const json = { 'content-type': 'application/json' };
  if (cfg.format === 'openai') {
    return { url: cfg.endpoint, headers: { ...json, authorization: `Bearer ${cfg.key}` }, body: JSON.stringify({ model: cfg.model, temperature: 0, messages: [{ role: 'system', content: system }, ...messages] }) };
  }
  if (cfg.format === 'bedrock') {
    const url = `${cfg.endpoint.replace(/\/+$/, '')}/model/${encodeURIComponent(cfg.model)}/converse`;
    return {
      url, headers: { ...json, authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({ system: [{ text: system }], messages: messages.map((m) => ({ role: m.role, content: [{ text: m.content }] })), inferenceConfig: { maxTokens, temperature: 0 } }),
    };
  }
  return { url: cfg.endpoint, headers: { ...json, 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens, temperature: 0, system, messages }) };
}

export function extractText(cfg, j) {
  if (cfg.format === 'openai') return j.choices?.[0]?.message?.content;
  if (cfg.format === 'bedrock') return j.output?.message?.content?.map((b) => b.text ?? '').join('');
  return j.content?.map((b) => b.text ?? '').join('');
}
