import { buildIaPromptByScope } from '../lib/iaAnalyzePromptBuilders.js';
import { buildInsightsSynthesisPrompt } from '../lib/insightsSynthesisPromptBuilder.js';
import { PT_BR_SYSTEM_INSTRUCTION } from '../lib/prompts/ptBrSystemInstruction.js';
import { extractJsonFromText } from '../utils/extractJsonFromText.js';
import { validateIaBatchResponse } from '../validations/iaBatchResponse.validation.js';
import { validateInsightsSynthesisResponse } from '../validations/insightsSynthesis.validation.js';
import type { AnalyzeBatchWithIaParams, DiagnoseScopeParams, IaApiClient, IaApiClientErrorCode, ParsedIaResponse, SynthesizeInsightsParams } from '../../types/iaApiClient.types.js';
import { IaApiClientError, RETRYABLE_STATUS, runWithRetry } from './shared/retry.js';
import { buildCompanyQuestionSuggestionsPrompt } from '../lib/companyQuestionSuggestionsPrompt.js';
import { parseCompanyQuestionSuggestions } from '../validations/companyQuestionSuggestions.validation.js';
import { buildScopeDiagnosisPrompt } from '../lib/scopeDiagnosisPrompt.js';
import { parseScopeDiagnosisResult } from '../validations/scopeDiagnosis.validation.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_OUTPUT_TOKENS = 16_384;
const DEFAULT_OPENROUTER_MODEL = 'openrouter/auto';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function providerCode(status: number): IaApiClientErrorCode {
  if (status === 401) return 'ia_provider_auth_error';
  if (status === 402) return 'ia_provider_credits_exhausted';
  if (status === 429) return 'ia_provider_rate_limited';
  if ([404, 502, 503, 504].includes(status)) return 'ia_provider_unavailable';
  return 'ia_provider_error';
}

/**
 * Nunca inclui mensagem/raw/metadata do provedor: podem ecoar chave ou prompt.
 * `midGeneration` marca o erro que veio num HTTP 200, depois de a resposta começar.
 */
class OpenRouterHttpError extends IaApiClientError {
  constructor(public status: number, public retryAfterMs: number | null, public midGeneration = false) {
    super(`OpenRouter provider error (status=${status})`, providerCode(status));
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1_000) : null;
}

function errorStatus(error: unknown): number {
  const code = isObject(error) ? error.code : undefined;
  const status = typeof code === 'number' || (typeof code === 'string' && /^\d{3}$/.test(code)) ? Number(code) : NaN;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
}

/** Metadados permitidos nos logs; nunca inclui resposta, raciocínio ou credenciais. */
function safeLabel(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z0-9._:/-]{1,120}$/.test(value) && !value.startsWith('sk-') ? value : 'unknown';
}

const KNOWN_FINISH_REASONS = ['stop', 'length', 'content_filter', 'error', 'tool_calls', 'function_call'];

function readFinishReason(choice: Record<string, unknown>): string {
  return typeof choice.finish_reason === 'string' && KNOWN_FINISH_REASONS.includes(choice.finish_reason) ? choice.finish_reason : 'unknown';
}

function readContentLength(message: unknown): number {
  return isObject(message) && typeof message.content === 'string' ? message.content.length : 0;
}

function firstChoice(payload: Record<string, unknown>): unknown {
  return Array.isArray(payload.choices) ? payload.choices[0] : undefined;
}

/**
 * Nome do provedor que atendeu a chamada (ex.: "Google AI Studio"), lido só do
 * campo `provider` da resposta ou do `metadata.provider_name` de um erro. Aceita
 * espaço, ao contrário do id do modelo; fora do formato ou parecido com a chave,
 * vira "unknown".
 */
function servedProvider(payload: unknown, apiKey: string): string | undefined {
  if (!isObject(payload)) return undefined;
  const fromError = (error: unknown) => (isObject(error) && isObject(error.metadata) ? error.metadata.provider_name : undefined);
  const choice = firstChoice(payload);
  const name = [payload.provider, fromError(payload.error), fromError(isObject(choice) ? choice.error : undefined)]
    .find(value => typeof value === 'string' && value.trim() !== '');
  if (typeof name !== 'string') return undefined;
  return /^[a-zA-Z0-9 ._:/-]{1,60}$/.test(name) && !name.startsWith('sk-') && !(apiKey && name.includes(apiKey)) ? name : 'unknown';
}

export function createOpenRouterClient(params: { apiKey: string; model?: string }): IaApiClient {
  const model = params.model?.trim() || DEFAULT_OPENROUTER_MODEL;
  async function requestJson(prompt: string, task: 'analysis' | 'synthesis' | 'questions' | 'diagnosis', itemCount: number): Promise<unknown> {
    // Diagnóstico da última tentativa: cada nova tentativa começa do zero.
    let httpStatus: number | undefined;
    let finishReason: string | undefined;
    let contentLength = 0;
    let provider: string | undefined;
    try {
      const result = await runWithRetry<Record<string, unknown>>(async () => {
        httpStatus = undefined;
        finishReason = undefined;
        contentLength = 0;
        provider = undefined;
        let response: Response;
        try {
          response = await fetch(OPENROUTER_URL, {
            ...(task === 'questions' ? { signal: AbortSignal.timeout(60_000) } : {}),
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${params.apiKey}` },
            body: JSON.stringify({
              model,
              messages: [
                { role: 'system', content: PT_BR_SYSTEM_INSTRUCTION },
                { role: 'user', content: prompt },
              ],
              temperature: 0.2,
              // Em modelos de raciocínio o limite inclui os tokens de "pensamento": um teto
              // baixo corta a resposta antes do JSON (finish_reason=length). Só os tokens
              // usados são cobrados, então perguntas usam o mesmo teto das análises.
              max_tokens: MAX_OUTPUT_TOKENS,
              response_format: { type: 'json_object' },
              provider: { require_parameters: true },
            }),
          });
        } catch {
          throw new IaApiClientError('Unable to contact OpenRouter', 'failed_ia_request');
        }
        httpStatus = response.status;
        const payload: unknown = await response.json().catch(() => null);
        provider = servedProvider(payload, params.apiKey);
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
        if (!response.ok) throw new OpenRouterHttpError(response.status, retryAfter);
        if (isObject(payload) && payload.error != null) throw new OpenRouterHttpError(errorStatus(payload.error), retryAfter);
        if (!isObject(payload)) throw new IaApiClientError('Invalid OpenRouter response envelope', 'invalid_provider_response');
        // O provedor pode cair depois de começar a responder: o HTTP é 200 e o erro vem
        // na escolha, com o texto pela metade. Lançado aqui dentro, entra no retry como
        // o erro HTTP; fora dele, uma queda transitória derrubava o lote na primeira vez.
        const choice = firstChoice(payload);
        if (isObject(choice) && choice.error != null) {
          finishReason = readFinishReason(choice);
          contentLength = readContentLength(choice.message);
          throw new OpenRouterHttpError(errorStatus(choice.error), null, true);
        }
        return payload;
      }, {
        label: 'OpenRouter',
        isRetryable: error => task !== 'questions' && error instanceof OpenRouterHttpError && RETRYABLE_STATUS.has(error.status),
        suggestedDelayMs: error => error instanceof OpenRouterHttpError ? error.retryAfterMs : null,
        detail: error => [
          provider ? `provider=${provider}` : null,
          error instanceof OpenRouterHttpError && error.midGeneration ? 'durante a geração' : null,
        ].filter(Boolean).join(' ') || null,
      });

      const choice = firstChoice(result);
      if (!isObject(choice)) throw new IaApiClientError('OpenRouter response has no completion choice', 'invalid_provider_response');
      finishReason = readFinishReason(choice);
      const message = choice.message;
      contentLength = readContentLength(message);
      if (finishReason === 'error') throw new IaApiClientError('OpenRouter generation failed', 'ia_provider_error');
      if (finishReason === 'length') throw new IaApiClientError('AI response truncated (length)', 'truncated_ai_response');
      if (finishReason === 'content_filter' || (isObject(message) && message.refusal)) throw new IaApiClientError('AI refused to produce an analysis', 'ai_response_refused');
      if (!isObject(message)) throw new IaApiClientError('OpenRouter response has no message', 'invalid_provider_response');
      const content = message.content;
      if (content == null || (typeof content === 'string' && !content.trim())) throw new IaApiClientError('AI returned no content', 'empty_ai_response');
      if (typeof content !== 'string') throw new IaApiClientError('Unexpected AI content type', 'invalid_provider_response');
      try {
        try {
          return JSON.parse(content);
        } catch {
          return JSON.parse(extractJsonFromText(content));
        }
      } catch {
        throw new IaApiClientError('Invalid AI response JSON', 'invalid_ai_response');
      }
    } catch (error) {
      const failure = error instanceof IaApiClientError ? error : new IaApiClientError('Unable to process OpenRouter response', 'invalid_provider_response');
      console.error('[ia-analyze] OpenRouter failure', {
        code: failure.code, model: model.includes(params.apiKey) ? 'unknown' : safeLabel(model),
        task, itemCount, httpStatus,
        providerStatus: failure instanceof OpenRouterHttpError ? failure.status : undefined,
        finishReason, contentLength, provider,
      });
      throw failure;
    }
  }

  return {
    async generateCompanyQuestions(context) {
      return parseCompanyQuestionSuggestions(await requestJson(buildCompanyQuestionSuggestionsPrompt(context), 'questions', 3));
    },
    async analyzeBatch(batchParams: AnalyzeBatchWithIaParams): Promise<ParsedIaResponse> {
      const parsed = await requestJson(buildIaPromptByScope({
        scopeType: batchParams.scopeType,
        enterpriseContext: batchParams.enterpriseContext,
        feedbacks: batchParams.feedbacks,
        languageRepair: batchParams.languageRepair,
      }), 'analysis', batchParams.feedbacks.length);
      validateIaBatchResponse(parsed, batchParams.feedbacks);
      return parsed;
    },
    async synthesizeInsights(synthesisParams: SynthesizeInsightsParams) {
      const parsed = await requestJson(
        buildInsightsSynthesisPrompt(synthesisParams),
        'synthesis',
        synthesisParams.partialInsights.length,
      );
      validateInsightsSynthesisResponse(parsed);
      return parsed;
    },
    async diagnoseScope({ request, languageRepair }: DiagnoseScopeParams) {
      const parsed = await requestJson(
        buildScopeDiagnosisPrompt(request, languageRepair),
        'diagnosis',
        request.comment_samples.length,
      );
      return parseScopeDiagnosisResult(parsed, request.previous !== null);
    },
  };
}
