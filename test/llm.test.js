import test from 'node:test';
import assert from 'node:assert/strict';
import { llmConfig, buildFacts, validate, reasonAboutClauses } from '../src/llm/clauseReasoner.js';

const OK = { LLM_ENDPOINT: 'https://llm.example.in/v1/messages', LLM_API_KEY: 'k', LLM_MODEL: 'm', LLM_REGION_ACK: 'in', LLM_ALLOWED_HOSTS: 'llm.example.in' };
const clauseTexts = [{ clause: '4.2', text: 'Proportionate deduction. If the insured stays in a room with rent above the limit in 4.1, room rent is paid up to the limit.' }, { clause: '5.1', text: 'Non-payable items. The following are not payable: admission kit, toiletries.' }];
const ctx = { plan: 'senior', rulesVersion: '2027', claimType: 'inpatient', decision: 'partial', payableAmount: 40000, clauseTexts, lines: [{ description: 'Room rent', billed: 15000, payable: 10500, reason: 'x', clause: '4.2' }] };
const reply = (obj) => async () => ({ ok: true, json: async () => ({ content: [{ text: JSON.stringify(obj) }] }) });

test('disabled unless fully configured, in India, https and on the allow-list', () => {
  assert.equal(llmConfig({}).why, 'not_configured');
  assert.equal(llmConfig({ ...OK, LLM_REGION_ACK: '' }).why, 'region_not_acknowledged');
  assert.equal(llmConfig({ ...OK, LLM_ENDPOINT: 'http://llm.example.in/x' }).why, 'endpoint_not_https');
  assert.equal(llmConfig({ ...OK, LLM_ALLOWED_HOSTS: 'other.in' }).why, 'host_not_allowed');
  assert.equal(llmConfig(OK).enabled, true);
});

test('does not call out when disabled', async () => {
  let called = false;
  assert.equal(await reasonAboutClauses(ctx, { env: {}, fetchFn: async () => { called = true; } }), null);
  assert.equal(called, false);
});

test('facts sent are de-identified', () => {
  const f = JSON.stringify(buildFacts({ ...ctx, patientName: 'Geeta Saxena', hospital: 'Apollo', admissionDate: '2027-02-01', claimId: 'CLM001' }));
  for (const bad of ['Geeta', 'Apollo', '2027-02-01', 'CLM001']) assert.ok(!f.includes(bad), bad);
});

test('keeps only interpretations that cite a real clause and quote it verbatim', () => {
  const { kept, dropped } = validate({ interpretations: [
    { clause: '4.2', interpretation: 'Room rent was above the limit so other lines were reduced.', quote: 'room rent is paid up to the limit' },
    { clause: '4.2', interpretation: 'Made-up quote that is not in the policy text.', quote: 'rent is always fully refunded' },
    { clause: '9.9', interpretation: 'A clause that was never cited on this claim.', quote: 'anything at all here' },
    { clause: '5.1', interpretation: 'short', quote: 'admission kit, toiletries' }] }, clauseTexts);
  assert.equal(kept.length, 1); assert.equal(kept[0].clause, '4.2'); assert.equal(dropped, 3);
});

test('end to end with a stub model: accepted output is advisory and audited; sends key only in header, never changes amounts', async () => {
  const events = []; let seen;
  const fetchFn = async (url, o) => { seen = { url, o }; return reply({ interpretations: [{ clause: '5.1', interpretation: 'Admission kit is on the non-payable list so it was removed.', quote: 'admission kit, toiletries' }] })(); };
  const r = await reasonAboutClauses(ctx, { env: OK, fetchFn, audit: { append: (e) => events.push(e) } });
  assert.equal(r.advisory, true); assert.equal(r.interpretations.length, 1); assert.equal(r.dropped, 0);
  assert.equal(seen.o.headers['x-api-key'], 'k'); assert.ok(!seen.o.body.includes('"k"')); assert.equal(seen.o.redirect, 'error');
  assert.equal(events[0].event, 'llm_clause_reasoning'); assert.equal(events[0].accepted, 1);
  assert.equal(ctx.payableAmount, 40000);
});

test('any failure returns null and is audited, never throws', async () => {
  const events = [];
  for (const fetchFn of [async () => ({ ok: false, status: 503 }), async () => { throw new Error('timeout'); }, async () => ({ ok: true, json: async () => ({ content: [{ text: 'not json' }] }) })]) {
    assert.equal(await reasonAboutClauses(ctx, { env: OK, fetchFn, audit: { append: (e) => events.push(e) } }), null);
  }
  assert.equal(events.length, 3); assert.ok(events.every((e) => e.event === 'llm_clause_reasoning_failed'));
});

// ---- Amazon Bedrock (in-country India) ----
import { checkBedrock, buildRequest, extractText } from '../src/llm/client.js';
import { answer } from '../src/chat.js';
const BR = { LLM_FORMAT: 'bedrock', LLM_ENDPOINT: 'https://bedrock-runtime.ap-south-1.amazonaws.com', LLM_ALLOWED_HOSTS: 'bedrock-runtime.ap-south-1.amazonaws.com', LLM_REGION_ACK: 'in', LLM_API_KEY: 'bk', LLM_MODEL: 'in.anthropic.claude-sonnet-x:0' };

test('bedrock: only India endpoints and India-only model ids are accepted', () => {
  assert.equal(llmConfig(BR).enabled, true);
  assert.equal(llmConfig({ ...BR, LLM_MODEL: 'anthropic.claude-sonnet-x:0' }).enabled, true); // plain in-region id
  for (const m of ['global.anthropic.claude-x:0', 'apac.anthropic.claude-x:0', 'us.anthropic.claude-x:0', 'eu.anthropic.claude-x:0'])
    assert.equal(llmConfig({ ...BR, LLM_MODEL: m }).why, 'bedrock_model_profile_not_india_only', m);
  const us = 'https://bedrock-runtime.us-east-1.amazonaws.com';
  assert.equal(llmConfig({ ...BR, LLM_ENDPOINT: us, LLM_ALLOWED_HOSTS: new URL(us).hostname }).why, 'bedrock_endpoint_must_be_india_region');
  assert.equal(checkBedrock('https://bedrock-runtime.ap-south-2.amazonaws.com', 'in.x'), null); // Hyderabad is fine
});

test('bedrock: Converse request shape, model id encoded in the path, key only in the header', () => {
  const cfg = llmConfig(BR);
  const rq = buildRequest(cfg, { system: 'SYS', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }], maxTokens: 50 });
  assert.equal(rq.url, 'https://bedrock-runtime.ap-south-1.amazonaws.com/model/in.anthropic.claude-sonnet-x%3A0/converse');
  assert.equal(rq.headers.authorization, 'Bearer bk'); assert.ok(!rq.body.includes('bk'));
  const b = JSON.parse(rq.body); assert.deepEqual(b.system, [{ text: 'SYS' }]); assert.deepEqual(b.messages[0], { role: 'user', content: [{ text: 'hi' }] }); assert.equal(b.inferenceConfig.maxTokens, 50);
  assert.equal(extractText(cfg, { output: { message: { content: [{ text: 'a' }, { text: 'b' }] } } }), 'ab');
});

test('bedrock: clause reasoner and officer chat both work end to end against a stubbed Converse reply', async () => {
  const seen = [];
  const mk = (obj) => async (url, o) => { seen.push(url); return { ok: true, json: async () => ({ output: { message: { content: [{ text: JSON.stringify(obj) }] } } }) }; };
  const r = await reasonAboutClauses(ctx, { env: BR, fetchFn: mk({ interpretations: [{ clause: '5.1', interpretation: 'Admission kit is non-payable so it was removed.', quote: 'admission kit, toiletries' }] }) });
  assert.equal(r.interpretations.length, 1);
  const row = { claim_id: 'C', decision: 'partial', payable: 1, claim_type: 'inpatient', rules_version: '2026', flags: [] };
  const c = await answer({ question: 'What is the diagnosis?', row, fields: {}, detail: { pageText: [{ idx: 0, file: 'a', page: 1, type: 'discharge', text: 'Diagnosis: Pneumonia' }] } }, { env: { ...BR, LLM_ALLOW_DOCUMENT_TEXT: '1' }, fetchFn: mk({ answer: 'Pneumonia.', citations: [{ source: 'page-1', quote: 'Diagnosis: Pneumonia' }] }) });
  assert.equal(c.mode, 'ai'); assert.equal(c.citations[0].page, 1);
  assert.ok(seen.every((u) => u.startsWith('https://bedrock-runtime.ap-south-1.amazonaws.com/model/') && u.endsWith('/converse')));
});
