# Turning on the AI features (optional)

Two features use a language model, both off by default and both advisory only (amounts and decisions never depend on them):
- **Clause explanations** on each claim (sends de-identified facts and policy wording only).
- **Officer chat, AI mode** (sends the claim's document text, names included, so it needs one extra switch).

## Recommendation: Claude on Amazon Bedrock, India in-country profile

Why: the brief requires claim data to stay in India. As of the sources below, AWS offers Anthropic Claude models in Bedrock with an **India geographic inference profile** that routes only between Mumbai (`ap-south-1`) and Hyderabad (`ap-south-2`). Model IDs with the **`in.`** prefix are that profile.

**Do not** use the `global.` profile (it can route to any AWS region) or the `apac.`/`us.`/`eu.` ones. The app refuses to start the AI feature if the model id has any of those prefixes or the endpoint is outside `ap-south-1`/`ap-south-2`.

The direct Anthropic API and most other hosted model APIs give no India-only processing guarantee, so they are not suitable for real claims.

Which model: these tasks are light (short explanations, short answers with quotes). A smaller, cheaper model in the Haiku or Sonnet class is enough; start with the smaller one and move up only if answers are weak. Pick from the models actually listed for the `in.` profile in your console; availability changes. Check current pricing in the Bedrock console.

Sources (read the live pages before relying on them, they disagree in places on routing details):
[AWS: Claude in India with cross-Region inference](https://aws.amazon.com/blogs/machine-learning/amazon-bedrock-expands-claude-model-availability-to-india-cross-region-inference/),
[AWS: geographic cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/geographic-cross-region-inference.html),
[AWS: inference profile support by region](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html).

Alternative with the same settings: OpenAI models are also offered through Bedrock's India profile ([AWS announcement](https://aws.amazon.com/blogs/machine-learning/introducing-openai-models-on-amazon-bedrock-for-in-country-inferencing-in-india/)); the app talks to Bedrock through the model-neutral Converse API, so only the model id changes.

## What you need from AWS (you, not me)
1. An AWS account (or Starr's), with the Bedrock service available in Mumbai.
2. In the Bedrock console, region **Mumbai (ap-south-1)**: request access to the model you chose.
3. Inference profiles page: copy the **`in.`** profile id for that model.
4. Create a **Bedrock API key** (Bedrock console, API keys). Treat it as a secret. The app authenticates with this key only; it does not implement IAM/SigV4 signing, so if your account policy forbids API keys this setup will not work without more code.
5. Ask Starr's security and legal teams to approve sending claim data to that endpoint before any real claim goes through. Confirm the AWS zero-retention terms that apply to you.

## Settings
```
LLM_FORMAT=bedrock
LLM_ENDPOINT=https://bedrock-runtime.ap-south-1.amazonaws.com
LLM_ALLOWED_HOSTS=bedrock-runtime.ap-south-1.amazonaws.com
LLM_MODEL=<the in. profile id from step 3>
LLM_API_KEY=<the Bedrock API key>
LLM_REGION_ACK=in                  # your statement that processing is in India with no retention
LLM_ALLOW_DOCUMENT_TEXT=1          # only if you also want AI answers in the officer chat
```
Put the key in the host's secret store, not in the repo. Restart the app after changing settings.

## Check it works (use test claims only)
1. Process a test claim. Open it: a "Clause explanation (AI-written, advisory)" card should appear within about 20 seconds. Quotes in it must match the clause text.
2. Ask the chat a question that is answered in a document. The reply is labelled "Assistant (AI, check the citations)" and each citation links to a page.
3. Ask something the documents do not answer. Expect "could not support an answer".
4. Check the audit log for `llm_clause_reasoning` and `officer_chat_model_call` entries.
5. If the model is unreachable or misconfigured the app falls back silently to search mode and the clause card is absent. The reason is in the audit log (`llm_clause_reasoning_failed`).

## Status
Built and unit-tested against stubbed replies in the Anthropic, OpenAI-style and Bedrock Converse formats. **Never run against a real model.** The first real call may reveal a request-format difference; the failure shows up in the audit log, not in claim results.
