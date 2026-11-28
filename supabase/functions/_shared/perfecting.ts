/**
 * Cliente da API Perfecting para o motor de export.
 *
 * ⚠️ Contrato VERIFICADO contra o código real da Perfecting (small-mvp):
 *  - login: POST {API}/auth/login  (x-www-form-urlencoded; remover prefixo "Bearer ")
 *  - offer/generate: corpo usa `offer_description` (NÃO general_description)
 *  - offer/create: corpo usa `general_description`; resposta traz `name` (= offer_name)
 *  - context/generate: `aditional_instructions` (typo real da API)
 *  - case setup generate: POST {API}/role_plays/generate  (NÃO /case_setup/generate)
 *  - case setup create:  POST {API}/role_plays/case_setup/create  (SEM ?generate_case_prompt)
 *  - call_context: backend espera `call_context_type_id` (int), resolvido de /role_plays/call_contexts
 *
 * Ambientes: HML e produção usam secrets pareados
 * (PERFECTING_HML_* / PERFECTING_PROD_*). O trio legado PERFECTING_*
 * ainda vale como fallback de HML.
 *
 * Create: produção usa o payload legado (spread + voice null). HML usa
 * builders estritos (Offer/Context/CaseSetup CRUD.Create.Input) e,
 * no export, cria persona via /persona/generate_from_context. Produção
 * cria a persona depois, copiando o comprador (buildPersonaFromCaseSetup).
 */

import { retryDelayMs, shouldRetry } from "./retry-policy.ts";

export type PerfectingEnv = "hml" | "prod";

export interface PerfectingEnvConfig {
  api: string;
  email: string;
  password: string;
}

const DEFAULT_API: Record<PerfectingEnv, string> = {
  hml: "https://api-hml.perfecting.com.br",
  prod: "https://api.perfecting.com.br",
};

export function parsePerfectingEnv(value: unknown): PerfectingEnv {
  if (value === "hml" || value === "prod") return value;
  throw new PerfectingError(400, `environment inválido: ${String(value)}`);
}

/** Resolve API + superadmin do ambiente. Fallback legado: email/senha do trio
 *  PERFECTING_* para qualquer ambiente incompleto; API base legada só para HML. */
export function getEnvConfig(env: PerfectingEnv): PerfectingEnvConfig {
  const prefix = env === "hml" ? "PERFECTING_HML" : "PERFECTING_PROD";
  let api = (Deno.env.get(`${prefix}_API_BASE`) ?? "").trim();
  let email = (Deno.env.get(`${prefix}_SUPERADMIN_EMAIL`) ?? "").trim();
  let password = (Deno.env.get(`${prefix}_SUPERADMIN_PASSWORD`) ?? "").trim();

  const legacyEmail = (Deno.env.get("PERFECTING_SUPERADMIN_EMAIL") ?? "").trim();
  const legacyPassword = (Deno.env.get("PERFECTING_SUPERADMIN_PASSWORD") ?? "").trim();
  if (!email) email = legacyEmail;
  if (!password) password = legacyPassword;

  if (env === "hml" && !api) {
    api = (Deno.env.get("PERFECTING_API_BASE") ?? "").trim();
  }

  if (!api) api = DEFAULT_API[env];
  return { api: api.replace(/\/$/, ""), email, password };
}

/** True se email e senha do ambiente estão configurados. */
export function hasEnvConfig(env: PerfectingEnv): boolean {
  const { email, password } = getEnvConfig(env);
  return Boolean(email && password);
}

function apiBase(env: PerfectingEnv): string {
  return getEnvConfig(env).api;
}

function rp(env: PerfectingEnv): string {
  return `${apiBase(env)}/role_plays`;
}

/** Mount das SESSÕES de roleplay — outro prefixo, não é `rp(env)`. É onde mora o
 *  endpoint que remonta o prompt da call (o gate de verificação do envio). */
function rps(env: PerfectingEnv): string {
  return `${apiBase(env)}/role_plays_session`;
}

const FETCH_TIMEOUT_MS = 180_000; // /generate levam minutos
const MAX_RETRIES = 2; // 2 repetições (3 tentativas) — quando, ver retry-policy.ts

export class PerfectingError extends Error {
  status: number;
  detail: unknown;
  constructor(status: number, detail: unknown) {
    super(typeof detail === "string" ? detail : `HTTP ${status}`);
    this.status = status;
    this.detail = detail;
  }
}

/**
 * Teto de caracteres para texto livre mandado a endpoints de IA da Perfecting
 * (offer/generate, context/generate). Material colado pelo usuário pode ter
 * dezenas de milhares de caracteres — acima disso a API deles quebra com um
 * 500 genérico ("Internal server error.", sem detalhe) em vez de validar.
 * O texto completo continua salvo no nosso banco; só o payload de saída é cortado.
 */
export const MAX_API_TEXT_CHARS = 12_000;

export function truncateForApi(text: string, max = MAX_API_TEXT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trim()}\n\n[...material truncado — o original tem ${text.length} caracteres]`;
}

function stripBearer(token: unknown): string {
  const t = String(token ?? "");
  return t.toLowerCase().startsWith("bearer ") ? t.slice(7).trim() : t.trim();
}

/** Prazo próprio por chamada — para quem tem relógio apertado (ex.: process-import). */
export interface RequestTimeoutOptions {
  timeoutMs?: number;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST/PUT/PATCH JSON. Quando repetir é decidido por `shouldRetry`
 * (retry-policy.ts): 502/503/504 e falha de rede repetem; timeout só em PUT;
 * HTTP 500 e 4xx NUNCA — salvo `retryServerError` (geração com IA sem gravação).
 */
async function sendJson<T = unknown>(
  method: "POST" | "PUT" | "PATCH",
  url: string,
  token: string,
  body: unknown,
  /** 0 para operações que não podem repetir (ex.: criar agente, regenerar com IA). */
  maxRetries = MAX_RETRIES,
  /** Repetir também em HTTP 500. Só para chamadas que não gravam nada. */
  retryServerError = false,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetchWithTimeout(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // Sempre PerfectingError: quem trata o erro (e a UI) classifica pelo status.
      // 408 = estourou o nosso timeout; 0 = a conexão não completou.
      const isAbort = e instanceof DOMException && e.name === "AbortError";
      const kind = isAbort ? "timeout" : "network";
      if (shouldRetry({ method, kind, attempt, maxRetries })) {
        await new Promise((r) => setTimeout(r, retryDelayMs(attempt)));
        continue;
      }
      throw isAbort
        ? new PerfectingError(408, "timeout")
        : new PerfectingError(0, `falha de rede: ${e instanceof Error ? e.message : String(e)}`);
    }

    // Lê o corpo como texto primeiro e tenta JSON — assim um 500 com corpo
    // não-JSON (ou vazio) ainda preserva o conteúdo bruto no error_detail.
    const raw = await res.text().catch(() => "");
    let data: unknown = {};
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = { raw };
      }
    }
    if (res.ok) return data as T;

    if (shouldRetry({ method, kind: "http", status: res.status, attempt, maxRetries, retryServerError })) {
      await new Promise((r) => setTimeout(r, retryDelayMs(attempt)));
      continue;
    }

    // Extrai um detalhe útil: usa `.detail` quando existe e não é vazio;
    // senão cai pro corpo bruto (evita o inútil {"detail":{}}).
    const det = (data as { detail?: unknown })?.detail;
    const empty =
      det == null ||
      (typeof det === "object" && det !== null && Object.keys(det).length === 0) ||
      (typeof det === "string" && det.trim() === "");
    const detail = empty ? raw || data : det;
    if (res.status < 500) throw new PerfectingError(res.status, detail);
    // Em 5xx o `.detail` costuma ser um genérico "Internal server error." sem
    // pista nenhuma — guarda também endpoint + corpo bruto pra dar pra investigar
    // qual chamada específica quebrou (offer/generate vs offer/create etc.).
    throw new PerfectingError(res.status, {
      endpoint: url.replace(/^https?:\/\/[^/]+/, ""),
      apiDetail: detail,
      raw: raw.slice(0, 4000),
    });
  }
}

/**
 * Geração com IA que só DEVOLVE texto (offer/generate, context/generate,
 * role_plays/generate): não grava nada, então repetir é seguro — e nelas um 500
 * pode ser falha passageira do modelo. É o único lugar com `retryServerError`.
 */
function postJsonGenerate<T = unknown>(url: string, token: string, body: unknown): Promise<T> {
  return sendJson<T>("POST", url, token, body, MAX_RETRIES, true);
}

function postJson<T = unknown>(url: string, token: string, body: unknown): Promise<T> {
  return sendJson<T>("POST", url, token, body);
}

/** PUT idempotente: além de 502/503/504 e rede, repete também em timeout. */
function putJson<T = unknown>(url: string, token: string, body: unknown): Promise<T> {
  return sendJson<T>("PUT", url, token, body);
}

function patchJson<T = unknown>(url: string, token: string, body: unknown): Promise<T> {
  return sendJson<T>("PATCH", url, token, body);
}

// ── Auth ────────────────────────────────────────────────────────────────
export async function loginSuperadmin(
  env: PerfectingEnv,
  opts: RequestTimeoutOptions = {},
): Promise<string> {
  const { api, email, password } = getEnvConfig(env);
  if (!email || !password) {
    throw new PerfectingError(500, `credenciais Perfecting ausentes para ${env}`);
  }
  const form = new URLSearchParams({
    grant_type: "password",
    username: email,
    password,
  });
  const res = await fetchWithTimeout(`${api}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }, opts.timeoutMs);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new PerfectingError(res.status, (data as { detail?: unknown })?.detail ?? data);
  return stripBearer((data as { access_token?: string }).access_token);
}

export async function loginAsUser(
  env: PerfectingEnv,
  saToken: string,
  targetUserId: number,
  targetOrgId: number,
): Promise<string> {
  const { api, password } = getEnvConfig(env);
  const data = await postJson<{ access_token?: string }>(
    `${api}/superadmin/login_as_user`,
    saToken,
    {
      target_user_id: targetUserId,
      target_organization_id: targetOrgId,
      password_confirmation: password,
    },
  );
  return stripBearer(data.access_token);
}

// ── Superadmin: orgs + users (para list-orgs) ─────────────────────────────
export async function listOrganizations(
  env: PerfectingEnv,
  saToken: string,
): Promise<Array<{ id: number; name: string }>> {
  const res = await fetchWithTimeout(`${apiBase(env)}/superadmin/organizations`, {
    method: "GET",
    headers: { Authorization: `Bearer ${saToken}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new PerfectingError(res.status, data);
  return (data as { items?: Array<{ id: number; name: string }> }).items ?? [];
}

export async function findManagerUserId(
  env: PerfectingEnv,
  saToken: string,
  orgId: number,
  /** Gestor-alvo já gravado na conexão: mantido enquanto for gestor/admin ativo. */
  currentUserId: number | null = null,
): Promise<number | null> {
  const res = await fetchWithTimeout(
    `${apiBase(env)}/superadmin/users?organization_id=${orgId}`,
    { method: "GET", headers: { Authorization: `Bearer ${saToken}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new PerfectingError(res.status, data);
  const items = (data as { items?: ManagerCandidate[] }).items ?? [];
  return pickManagerUser(items, currentUserId)?.id ?? null;
}

export interface ManagerCandidate {
  id: number;
  is_active?: boolean;
  /** `user` | `manager` | `admin` (o backend aceita apelidos como "gestor"). */
  role_uuid?: string | null;
}

const MANAGER_ROLES = new Set(["manager", "gestor", "gerente", "admin", "administrador"]);

/**
 * Quem a conexão impersona. O envio escreve com `manager_access`: o primeiro
 * usuário ativo da org pode ser um representante, e aí todo POST volta 403.
 * Prefere gestor/admin ativo; sem nenhum, cai no primeiro ativo (comportamento antigo).
 *
 * `currentUserId` = quem a conexão já impersona. Se ele é gestor/admin ativo, fica:
 * trocar de usuário a cada sincronização esconderia do novo os roleplays "Em
 * desenvolvimento" que o anterior criou (a Perfecting só os mostra ao criador).
 */
export function pickManagerUser<T extends ManagerCandidate>(
  items: readonly T[],
  currentUserId: number | null = null,
): T | undefined {
  const active = items.filter((u) => u.is_active !== false);
  const managers = active.filter((u) => MANAGER_ROLES.has(String(u.role_uuid ?? "").trim().toLowerCase()));
  const current = currentUserId != null ? managers.find((u) => u.id === currentUserId) : undefined;
  return current ?? managers[0] ?? active[0] ?? items[0];
}

// ── call_context_type_slug → id ───────────────────────────────────────────
function slugify(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export async function resolveCallContextTypeId(
  env: PerfectingEnv,
  token: string,
  slug: string | null | undefined,
): Promise<number | undefined> {
  if (!slug || !slug.trim() || /^\d+$/.test(slug.trim())) return undefined;
  const res = await fetchWithTimeout(`${rp(env)}/call_contexts`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return undefined;
  const data = await res.json().catch(() => []);
  if (!Array.isArray(data)) return undefined;
  const target = slug.trim().toLowerCase();
  for (const group of data as Array<{ call_context_types?: Array<{ id: number; name: string }> }>) {
    for (const ctx of group.call_context_types ?? []) {
      if (typeof ctx?.id === "number" && typeof ctx?.name === "string") {
        if (slugify(ctx.name) === target) return ctx.id;
      }
    }
  }
  return undefined;
}

export interface CallContextType {
  id: number;
  name: string;
  slug: string;
  group: string;
  stage?: string;
}

/** Acha o tipo de chamada pelo slug (derivado do nome, igual em HML e PROD). */
export function matchCallContextSlug(
  items: CallContextType[],
  slug: string | null | undefined,
): CallContextType | undefined {
  if (!slug || !slug.trim()) return undefined;
  const target = slug.trim().toLowerCase();
  return items.find((c) => c.slug === target);
}

/** Lista os tipos de call_context (achatados) para alimentar a UI/fallback. */
export async function listCallContexts(
  env: PerfectingEnv,
  token: string,
  opts: RequestTimeoutOptions = {},
): Promise<CallContextType[]> {
  const res = await fetchWithTimeout(`${rp(env)}/call_contexts`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  }, opts.timeoutMs);
  if (!res.ok) throw new PerfectingError(res.status, await res.text().catch(() => ""));
  const data = await res.json().catch(() => []);
  const out: CallContextType[] = [];
  for (const group of (Array.isArray(data) ? data : []) as Array<{
    name?: string;
    call_context_types?: Array<{ id: number; name: string; stage?: string }>;
  }>) {
    for (const ctx of group.call_context_types ?? []) {
      if (typeof ctx?.id === "number" && typeof ctx?.name === "string") {
        out.push({
          id: ctx.id,
          name: ctx.name,
          slug: slugify(ctx.name),
          group: group.name ?? "",
          stage: ctx.stage,
        });
      }
    }
  }
  return out;
}

// ── Conteúdo context-wide: objeções e guardrails ──────────────────────────
//
// A IA da Perfecting gera objeções sozinha durante a implementação, mas genéricas.
// Quando o material do cliente já traz objeções reais (com a fala do comprador e a
// condição de cedência) ou regras de comportamento validadas, é muito melhor mandar
// as dele. O que é criado NO CONTEXTO vale para todo case_setup daquele context_id
// (`GET /case_setup_{id}/objections?include_context_wide=true`) — ou seja, para todas as
// etapas do playbook. Por isso, no modo playbook, objeção vai por case_setup (abaixo).

export interface ObjectionType {
  id: number;
  slug: string;
  name: string;
}

/** Tipos de objeção da plataforma (preço, timing, autoridade…), para resolver slug → id. */
export async function listObjectionTypes(
  env: PerfectingEnv,
  token: string,
  opts: RequestTimeoutOptions = {},
): Promise<ObjectionType[]> {
  const data = await getJson<unknown>(`${rp(env)}/objection_types`, token, opts.timeoutMs);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
    .filter((o) => typeof o.id === "number" && typeof o.slug === "string")
    .map((o) => ({
      id: o.id as number,
      slug: o.slug as string,
      name: typeof o.name === "string" ? o.name : (o.slug as string),
    }));
}

/** IDs de `role_plays.difficulty_level` na Perfecting (1=Fácil, 2=Moderado, 3=Difícil). */
export const DIFFICULTY_LEVEL_IDS = [1, 2, 3] as const;

/**
 * Dificuldade legada (easy|medium|hard) → `difficulty_level_id` do catálogo.
 *
 * A API deriva sozinha quando o create não manda o id, mas mandar explícito é o
 * que garante que o roleplay e as objeções fiquem no MESMO nível: o prompt só
 * inclui objeção cujo `difficulty_level_id` é igual ao do case_setup, e as
 * objeções do material são gravadas com DIFFICULTY_LEVEL_IDS (os três).
 */
export const DIFFICULTY_LEVEL_ID_BY_SLUG: Record<string, number> = {
  easy: 1,
  medium: 2,
  hard: 3,
};

export function difficultyLevelIdFor(difficulty: string | null | undefined): number | undefined {
  if (!difficulty) return undefined;
  return DIFFICULTY_LEVEL_ID_BY_SLUG[difficulty.trim().toLowerCase()];
}

export interface ContextObjectionInput {
  objection_type_id: number;
  /**
   * Obrigatório na prática: o prompt do roleplay só inclui objeções com
   * `difficulty_level_id` IGUAL ao do case_setup — NULL nunca casa, e a objeção
   * fica cadastrada sem nunca chegar ao comprador.
   */
  difficulty_level_id: number;
  title: string;
  description?: string | null;
  details?: string | null;
  /** A condição de cedência ("Ceda se") — sem ela o comprador repete a objeção sem fim. */
  to_give_in_if?: string | null;
  /**
   * Objeção só desta persona. Atenção à regra do backend: se a persona da call tem
   * objeções próprias, as sem persona do contexto são IGNORADAS (nunca mistura).
   */
  persona_id?: number | null;
}

/** Objeções context-wide já cadastradas — base da idempotência (título + nível). */
export async function listContextObjections(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<
  Array<{ id: number; title: string; difficulty_level_id: number | null; persona_id: number | null }>
> {
  const data = await getJson<unknown>(`${rp(env)}/context_${contextId}/objections`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
    .filter((o) => typeof o.id === "number")
    .map((o) => ({
      id: o.id as number,
      title: typeof o.title === "string" ? o.title : "",
      difficulty_level_id: typeof o.difficulty_level_id === "number" ? o.difficulty_level_id : null,
      persona_id: typeof o.persona_id === "number" ? o.persona_id : null,
    }));
}

export async function createContextObjection(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  input: ContextObjectionInput,
): Promise<number | null> {
  const data = await postJson<{ id?: number }>(
    `${rp(env)}/context_${contextId}/objections`,
    token,
    input,
  );
  return typeof data.id === "number" ? data.id : null;
}

// Objeções de UM case_setup (uma etapa do playbook). É o escopo certo para objeção que
// só faz sentido num momento da jornada: a context-wide entra no prompt de TODAS as
// etapas, e o comprador passa a levantar objeção de fechamento na descoberta.

/** Só as objeções específicas do case_setup (a API omite as context-wide por padrão). */
export async function listCaseSetupObjections(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Array<{ id: number; title: string; difficulty_level_id: number | null }>> {
  const data = await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/objections`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
    .filter((o) => typeof o.id === "number")
    .map((o) => ({
      id: o.id as number,
      title: typeof o.title === "string" ? o.title : "",
      difficulty_level_id: typeof o.difficulty_level_id === "number" ? o.difficulty_level_id : null,
    }));
}

export async function createCaseSetupObjection(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  input: ContextObjectionInput,
): Promise<number | null> {
  const data = await postJson<{ id?: number }>(
    `${rp(env)}/case_setup_${caseSetupId}/objections`,
    token,
    input,
  );
  return typeof data.id === "number" ? data.id : null;
}

export interface ContextGuardrailInput {
  name: string;
  prompt: string;
}

export async function listContextGuardrails(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<Array<{ id: number; name: string }>> {
  const data = await getJson<unknown>(`${rp(env)}/context_${contextId}/guardrails`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((g): g is Record<string, unknown> => Boolean(g) && typeof g === "object")
    .filter((g) => typeof g.id === "number")
    .map((g) => ({
      id: g.id as number,
      name: typeof g.name === "string" ? g.name : "",
    }));
}

export async function createContextGuardrail(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  input: ContextGuardrailInput,
): Promise<number | null> {
  // `rubrics` é obrigatório no schema da API; vazio = o guardrail não pontua rubrica,
  // só orienta o comportamento do comprador.
  const data = await postJson<{ id?: number }>(
    `${rp(env)}/context_${contextId}/guardrails`,
    token,
    { name: input.name, prompt: input.prompt, rubrics: [] },
  );
  return typeof data.id === "number" ? data.id : null;
}

// ── Cadeia generate/create ────────────────────────────────────────────────
export interface GeneratedOffer {
  [k: string]: unknown;
  offer_name?: string;
  general_description?: string;
}

export async function generateOffer(
  env: PerfectingEnv,
  token: string,
  offerName: string,
  description: string,
): Promise<GeneratedOffer> {
  // ⚠️ campo é offer_description no generate
  return postJsonGenerate<GeneratedOffer>(`${rp(env)}/offer/generate`, token, {
    offer_name: offerName,
    offer_description: description,
    infer: true,
  });
}

const HML_OFFER_CREATE_REQUIRED = [
  "offer_name",
  "general_description",
  "target_audience_description",
  "target_industries_or_domains",
  "primary_problem_solved",
  "core_value_proposition",
  "key_features_and_benefits",
  "unique_selling_points",
  "competitive_differentiation",
  "delivery_method",
  "implementation_onboarding_process",
  "customer_support_model",
  "pricing_details_summary",
] as const;

function buildProdOfferCreate(
  generated: GeneratedOffer,
  offerName: string,
  description: string,
  url: string,
): Record<string, unknown> {
  return {
    ...generated,
    offer_name: generated.offer_name ?? offerName,
    general_description: generated.general_description ?? description,
    url,
  };
}

function buildHmlOfferCreate(
  generated: GeneratedOffer,
  offerName: string,
  description: string,
  url: string,
): Record<string, unknown> {
  const src: Record<string, unknown> = {
    ...generated,
    offer_name: generated.offer_name ?? offerName,
    general_description: generated.general_description ?? description,
  };
  const missing: string[] = [];
  const payload: Record<string, unknown> = {
    url: typeof url === "string" ? url : "",
  };
  for (const key of HML_OFFER_CREATE_REQUIRED) {
    const value = src[key];
    if (typeof value !== "string") missing.push(key);
    else payload[key] = value;
  }
  if (missing.length) {
    throw new PerfectingError(422, `offer/create HML sem campos: ${missing.join(", ")}`);
  }
  return payload;
}

export async function createOffer(
  env: PerfectingEnv,
  token: string,
  generated: GeneratedOffer,
  offerName: string,
  description: string,
  url: string,
): Promise<number> {
  // ⚠️ create usa general_description; resposta traz `name`
  const payload =
    env === "hml"
      ? buildHmlOfferCreate(generated, offerName, description, url)
      : buildProdOfferCreate(generated, offerName, description, url);
  let data: { id?: number; offer_id?: number };
  try {
    data = await postJson<{ id?: number; offer_id?: number }>(
      `${rp(env)}/offer/create`,
      token,
      payload,
    );
  } catch (e) {
    // 500 genérico aqui não diz nada — anexa o tamanho de cada campo do payload
    // que mandamos, pra achar qual campo (provavelmente vindo do /offer/generate
    // da própria Perfecting) está grande/estranho o suficiente pra quebrar o create.
    if (e instanceof PerfectingError) {
      const fieldLengths = Object.fromEntries(
        Object.entries(payload).map(([k, v]) => [
          k,
          typeof v === "string" ? v.length : typeof v,
        ]),
      );
      const base = typeof e.detail === "object" && e.detail !== null ? e.detail : { detail: e.detail };
      throw new PerfectingError(e.status, { ...base, payloadFieldLengths: fieldLengths });
    }
    throw e;
  }
  const id = typeof data.id === "number" ? data.id : data.offer_id;
  if (typeof id !== "number") throw new PerfectingError(502, "offer/create sem id");
  return id;
}

export async function generateContext(
  env: PerfectingEnv,
  token: string,
  offerId: number,
  additionalInstructions: string,
): Promise<Record<string, unknown>> {
  return postJsonGenerate(`${rp(env)}/context/generate`, token, {
    offer_id: offerId,
    aditional_instructions: additionalInstructions, // typo real da API
  });
}

const HML_CONTEXT_CREATE_REQUIRED = [
  "name",
  "target_description",
  "compelling_events",
  "strategic_priorities",
  "quantifiable_pain_points",
  "desired_future_state",
  "primary_value_drivers",
  "typical_decision_making_process",
  "risk_aversion_level",
  "persona_objections_and_concerns",
  "persona_awareness_of_the_problem",
  "persona_awareness_of_the_solutions",
  "persona_existing_solutions",
] as const;

function buildProdContextCreate(
  generated: Record<string, unknown>,
  offerId: number,
): Record<string, unknown> {
  return { ...generated, offer_id: offerId };
}

function buildHmlContextCreate(
  generated: Record<string, unknown>,
  offerId: number,
): Record<string, unknown> {
  const missing: string[] = [];
  const payload: Record<string, unknown> = { offer_id: offerId };
  for (const key of HML_CONTEXT_CREATE_REQUIRED) {
    const value = generated[key];
    if (typeof value !== "string") missing.push(key);
    else payload[key] = value;
  }
  if (missing.length) {
    throw new PerfectingError(422, `context/create HML sem campos: ${missing.join(", ")}`);
  }
  return payload;
}

export async function createContext(
  env: PerfectingEnv,
  token: string,
  generated: Record<string, unknown>,
  offerId: number,
): Promise<number> {
  const payload =
    env === "hml"
      ? buildHmlContextCreate(generated, offerId)
      : buildProdContextCreate(generated, offerId);
  const data = await postJson<{ id?: number }>(`${rp(env)}/context/create`, token, payload);
  if (typeof data.id !== "number") throw new PerfectingError(502, "context/create sem id");
  return data.id;
}

/**
 * `additional_instructions` da persona gerada do contexto, a partir do perfil do
 * rascunho (`contexts.target_notes`) e da variação entre personas. Sem isso a persona
 * só via o contexto, que o /context/generate reescreve tomando a oferta como base e
 * generalizando a pessoa descrita para um segmento: material de comprador "aluno"
 * numa oferta de curso saía com uma professora. O backend dá prioridade alta a este
 * campo sobre o contexto. null quando não há nada a mandar.
 */
export function profilePersonaInstructions(
  profile: unknown,
  variation?: unknown,
): string | null {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const parts: string[] = [];
  if (text(profile)) {
    parts.push(
      `Perfil do comprador descrito pelo cliente. A persona é uma pessoa deste perfil: respeite quem ela é (papel, idade, momento de vida, comportamento), mesmo que a oferta sugira outro público.\n\n${text(profile)}`,
    );
  }
  if (text(variation)) parts.push(`Como as personas variam entre si:\n${text(variation)}`);
  return parts.length > 0 ? truncateForApi(parts.join("\n\n")) : null;
}

export async function generatePersonaFromContext(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  additionalInstructions?: string | null,
): Promise<{ id: number; name: string | null }> {
  const data = await postJson<{
    persona?: { id?: number; name?: string | null };
  }>(`${rp(env)}/persona/generate_from_context`, token, {
    context_id: contextId,
    ...(additionalInstructions && { additional_instructions: additionalInstructions }),
  });
  const id = data.persona?.id;
  if (typeof id !== "number") {
    throw new PerfectingError(502, "persona/generate_from_context sem persona.id");
  }
  return { id, name: data.persona?.name ?? null };
}

/** Início do `PROMPT_INTERNAL_USE_MARKER` do backend: depois dele vem `{{ref_token}}`. */
const CASE_PROMPT_INTERNAL_MARKER = "### USO INTERNO";

/** persona_prompt a partir do case_prompt gravado: sem a parte de uso interno e sem `{{placeholders}}`. */
export function personaPromptFromCasePrompt(casePrompt: unknown): string {
  if (typeof casePrompt !== "string") return "";
  const cut = casePrompt.indexOf(CASE_PROMPT_INTERNAL_MARKER);
  const body = cut >= 0 ? casePrompt.slice(0, cut) : casePrompt;
  return body.replace(/\{\{[^}]*\}\}/g, "").trim();
}

/**
 * Payload do persona/create que copia o comprador de um case_setup já criado
 * (receita da migração da org 59 em PROD). O montador da chamada põe o
 * `persona_prompt` literalmente na seção de personalidade, então ele carrega o
 * case_prompt inteiro. Sem voz: os agentes de PROD recusam override de voz e a
 * chamada cai ao conectar (1008); sem voice_id a chamada usa a voz do próprio
 * agente, que é a do comprador. null quando o case_prompt ainda não existe.
 */
export function buildPersonaFromCaseSetup(
  caseSetup: Record<string, unknown>,
  contextId: number,
): Record<string, unknown> | null {
  const personaPrompt = personaPromptFromCasePrompt(caseSetup.case_prompt);
  if (!personaPrompt) return null;
  const profile = asObject(caseSetup.persona_profile) ?? {};
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    context_id: contextId,
    name: text(profile.name),
    job_title: text(profile.job_title),
    department: text(profile.department),
    description: text(profile.description),
    persona_prompt: personaPrompt,
    voice_id: null,
  };
}

/** Criação manual (sem IA). Sem retry: o endpoint não tem dedupe e duplicaria a persona. */
export async function createPersona(
  env: PerfectingEnv,
  token: string,
  payload: Record<string, unknown>,
): Promise<{ id: number; name: string | null }> {
  const data = await sendJson<{ id?: number; name?: string | null }>(
    "POST",
    `${rp(env)}/persona/create`,
    token,
    payload,
    0,
  );
  if (typeof data.id !== "number") throw new PerfectingError(502, "persona/create sem id");
  return { id: data.id, name: data.name ?? null };
}

/** Se a oferta/contexto ainda existe: ids guardados nas pontes podem ter sido apagados na Perfecting. */
export async function perfectingEntityExists(
  env: PerfectingEnv,
  token: string,
  entity: "offer" | "context",
  id: number,
): Promise<boolean> {
  try {
    await getJson(`${rp(env)}/${entity}_${id}`, token);
    return true;
  } catch (e) {
    if (e instanceof PerfectingError && e.status === 404) return false;
    throw e;
  }
}

/** case_setup cru (todos os campos), para quem precisa do case_prompt/persona_profile. */
export function getCaseSetupRaw(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Record<string, unknown>> {
  return getJson<Record<string, unknown>>(`${rp(env)}/case_setup_${caseSetupId}`, token);
}

export interface PersonaSummary {
  id: number;
  name: string | null;
  job_title: string | null;
}

/**
 * Personas já existentes num contexto. Espelha listCaseSetupIdsByContext: é a
 * fonte de verdade quando o stream do lote (openPersonaBatchStream) cair antes
 * de emitir `batch_ready`, e também o que permite reusar um contexto sem
 * recriar personas que um envio anterior já deixou lá.
 */
export async function listPersonasByContext(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<PersonaSummary[]> {
  const data = await getJson<unknown>(`${rp(env)}/persona/list?context_id=${contextId}`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === "object")
    .filter((p) => typeof p.id === "number")
    .map((p) => ({
      id: p.id as number,
      name: typeof p.name === "string" ? p.name : null,
      job_title: typeof p.job_title === "string" ? p.job_title : null,
    }));
}

export interface PersonaBatchOptions {
  companyCreationQuantity?: number;
  existingCompanyIds?: number[];
  genderIds?: number[];
  ageGroupIds?: number[];
  additionalInstructions?: string | null;
}

/**
 * Abre o stream SSE do lote de geração de personas (até 10 por chamada).
 *
 * ⚠️ De propósito FORA de postJson/fetchWithTimeout, mesmo motivo de
 * openPlaybookImplementationStream (mais abaixo neste arquivo): o job é longo — o
 * S3 do pipeline gera conteúdo de etapa/bloco para cada persona nova em CADA
 * case_setup já existente no contexto, então o tempo cresce com o histórico do
 * contexto, não só com a quantidade pedida — e um retry criaria um SEGUNDO
 * lote de N personas (não há chave de dedupe no endpoint). Quem chama
 * reconcilia por listPersonasByContext, nunca reabrindo o stream.
 */
export async function openPersonaBatchStream(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  personaQuantity: number,
  options: PersonaBatchOptions = {},
): Promise<Response> {
  const url = new URL(`${rp(env)}/persona/generate_batch/sse`);
  url.searchParams.set("context_id", String(contextId));
  url.searchParams.set("persona_quantity", String(personaQuantity));
  if (options.companyCreationQuantity) {
    url.searchParams.set("company_creation_quantity", String(options.companyCreationQuantity));
  }
  for (const id of options.existingCompanyIds ?? []) {
    url.searchParams.append("existing_company_ids", String(id));
  }
  for (const id of options.genderIds ?? []) url.searchParams.append("gender_ids", String(id));
  for (const id of options.ageGroupIds ?? []) url.searchParams.append("age_group_ids", String(id));
  const instructions = options.additionalInstructions?.trim();
  if (instructions) url.searchParams.set("additional_instructions", instructions);

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new PerfectingError(res.status, detail || "persona/generate_batch/sse sem corpo");
  }
  return res;
}

/**
 * Trava (personaId) ou destrava (null) a persona de um case_setup.
 *
 * `?generate_case_prompt=false` vai sempre explícito. Em PROD o default do PUT já é
 * `false` (OpenAPI de 10/11/2026); em backend mais antigo era `true`, e a API tentava
 * regenerar o case_prompt na mesma chamada e quebrava. O corpo é merge
 * parcial — mandar só `{ persona_id }` não apaga nenhum outro campo do
 * case_setup. A API NÃO valida se a persona pertence ao contexto do
 * case_setup; é responsabilidade de quem chama.
 */
export async function setCaseSetupPersona(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  personaId: number | null,
): Promise<void> {
  await putJson(
    `${rp(env)}/case_setup_${caseSetupId}?generate_case_prompt=false`,
    token,
    { persona_id: personaId },
  );
}

/**
 * Reescreve o `buyer_prior_knowledge` do case_setup. Vai pelo PUT (merge parcial, mesmo
 * cuidado com `generate_case_prompt` de `setCaseSetupPersona`); em PROD o PATCH também
 * aceita o campo (OpenAPI de 10/11/2026), mas o PUT vale nos dois ambientes. É o que a
 * cola mostra em "O que {persona} já sabe" e o
 * que o prompt do comprador usa quando a etapa não tem conhecimento próprio.
 */
export async function setCaseSetupPriorKnowledge(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  items: string[],
): Promise<void> {
  await putJson(
    `${rp(env)}/case_setup_${caseSetupId}?generate_case_prompt=false`,
    token,
    { buyer_prior_knowledge: items },
  );
}

/** Quais personas um roleplay aceita, já resolvido da árvore do catálogo. */
export interface CaseSetupPersonas {
  case_setup_id: number;
  training_name: string | null;
  /** true = travado nesta persona só; false = genérico (aceita todas do contexto). */
  has_specific_persona: boolean;
  personas: Array<{ id: number; name: string | null }>;
}

/**
 * Personas que cada roleplay de um contexto aceita — o read-back honesto do modo
 * multi-persona: é o MESMO endpoint que a tela de pré-chamada da Perfecting usa
 * para montar o seletor de persona, então o que vem aqui é o que o vendedor vai
 * ver (ela mostra o seletor quando há mais de uma persona aplicável).
 *
 * A API devolve `offer → contexts → personas → case_setups`, com o case_setup
 * genérico REPLICADO sob todas as personas do contexto; aqui a árvore é invertida
 * para `case_setup → personas`, que é o que a UI precisa.
 *
 * `/persona/catalog` existe em HML e em PROD (OpenAPI de 10/11/2026). Quem chama ainda
 * trata 404/405 como "sem catálogo", não como erro: custa nada e cobre backend antigo.
 */
export async function listCaseSetupPersonas(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<CaseSetupPersonas[]> {
  const data = await getJson<unknown>(
    `${rp(env)}/persona/catalog?context_id=${contextId}`,
    token,
  );
  const offers = Array.isArray(data) ? data : [];
  const byCaseSetup = new Map<number, CaseSetupPersonas>();

  for (const offer of offers) {
    const contexts = (offer as { contexts?: unknown[] })?.contexts ?? [];
    for (const context of contexts) {
      const personas = (context as { personas?: unknown[] })?.personas ?? [];
      for (const persona of personas) {
        const p = persona as {
          id?: unknown;
          name?: unknown;
          case_setups?: unknown[];
        };
        if (typeof p.id !== "number") continue;
        const personaRef = { id: p.id, name: typeof p.name === "string" ? p.name : null };
        for (const cs of p.case_setups ?? []) {
          const c = cs as {
            id?: unknown;
            training_name?: unknown;
            has_specific_persona?: unknown;
          };
          if (typeof c.id !== "number") continue;
          const entry = byCaseSetup.get(c.id) ?? {
            case_setup_id: c.id,
            training_name: typeof c.training_name === "string" ? c.training_name : null,
            has_specific_persona: c.has_specific_persona === true,
            personas: [],
          };
          entry.personas.push(personaRef);
          byCaseSetup.set(c.id, entry);
        }
      }
    }
  }
  return Array.from(byCaseSetup.values()).sort((a, b) => a.case_setup_id - b.case_setup_id);
}

/** Campos mínimos de um case_setup lido de volta — casar etapa↔roleplay e ver se terminou. */
export async function getCaseSetup(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<{
  id: number;
  playbook_call_type_id: number | null;
  persona_id: number | null;
  /** Último passo do ciclo de montagem da Perfecting: null = ciclo não terminou (ou falhou). */
  elevenlabs_agent_id: string | null;
}> {
  const data = await getJson<Record<string, unknown>>(`${rp(env)}/case_setup_${caseSetupId}`, token);
  return {
    id: caseSetupId,
    playbook_call_type_id:
      typeof data.playbook_call_type_id === "number" ? data.playbook_call_type_id : null,
    persona_id: typeof data.persona_id === "number" ? data.persona_id : null,
    elevenlabs_agent_id:
      typeof data.elevenlabs_agent_id === "string" && data.elevenlabs_agent_id
        ? data.elevenlabs_agent_id
        : null,
  };
}

// Passos isolados do ciclo de montagem de um roleplay na Perfecting — para completar
// um roleplay cujo ciclo falhou no meio (o worker deles pula a etapa e segue). Sem
// retry: são gerações com IA ou criação de agente de voz, que não podem duplicar.

export type CaseSetupRepairStep =
  | "behavior_guidance"
  | "objections"
  | "update_prompt"
  | "elevenlabs_agent"
  | "last_call_info";

const CASE_SETUP_REPAIR_PATHS: Record<CaseSetupRepairStep, { path: string; body: unknown }> = {
  behavior_guidance: { path: "behavior_guidance/regenerate", body: {} },
  objections: { path: "objections/generate", body: { scope: "global", overwrite: false } },
  update_prompt: { path: "unitary_cycle/update_case_prompt", body: {} },
  elevenlabs_agent: { path: "unitary_cycle/create_elevenlabs_agent", body: {} },
  last_call_info: { path: "playbook_last_call_info/regenerate", body: {} },
};

export async function runCaseSetupRepairStep(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  step: CaseSetupRepairStep,
): Promise<unknown> {
  const { path, body } = CASE_SETUP_REPAIR_PATHS[step];
  return sendJson("POST", `${rp(env)}/case_setup_${caseSetupId}/${path}`, token, body, 0);
}

export interface ScenarioInput {
  call_context_type_id?: number;
  scenario_difficulty_level?: string;
  training_objective?: string;
  training_targeted_sales_skills?: string;
  aditional_instructions?: string;
}

export async function generateCaseSetup(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  scenario: ScenarioInput,
): Promise<Record<string, unknown>> {
  // ⚠️ é /role_plays/generate, NÃO /case_setup/generate
  return postJsonGenerate(`${rp(env)}/generate`, token, {
    context_id: contextId,
    ...(scenario.call_context_type_id != null && {
      call_context_type_id: scenario.call_context_type_id,
    }),
    ...(scenario.scenario_difficulty_level && {
      scenario_difficulty_level: scenario.scenario_difficulty_level,
    }),
    ...(scenario.training_objective && { training_objective: scenario.training_objective }),
    ...(scenario.training_targeted_sales_skills && {
      training_targeted_sales_skills: scenario.training_targeted_sales_skills,
    }),
    ...(scenario.aditional_instructions && {
      aditional_instructions: scenario.aditional_instructions,
    }),
  });
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter((s) => s.length > 0);
  if (typeof value === "string" && value.trim()) {
    return value.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* verbatim às vezes chega string solta */
    }
  }
  return null;
}

function normalizeBuyerInstructions(value: unknown): Array<Record<string, unknown>> {
  const items = Array.isArray(value) ? value : [];
  return items.map((item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const row = item as Record<string, unknown>;
      return {
        trigger_conditions: asStringList(row.trigger_conditions),
        instructions: asStringList(row.instructions),
        tone_and_mood: typeof row.tone_and_mood === "string" ? row.tone_and_mood : "",
        desired_behaviors: asStringList(row.desired_behaviors),
        undesired_behaviors: asStringList(row.undesired_behaviors),
      };
    }
    if (typeof item === "string" && item.trim()) {
      return {
        trigger_conditions: [],
        instructions: [item],
        tone_and_mood: "",
        desired_behaviors: [],
        undesired_behaviors: [],
      };
    }
    return {
      trigger_conditions: [],
      instructions: [],
      tone_and_mood: "",
      desired_behaviors: [],
      undesired_behaviors: [],
    };
  });
}

/** Verbatim HML só vai cru se já tiver profiles objeto e voice model. */
export function isHmlCaseSetupComplete(payload: Record<string, unknown>): boolean {
  const model = payload.persona_voice_model_id;
  return (
    asObject(payload.company_profile) != null &&
    asObject(payload.persona_profile) != null &&
    typeof model === "string" &&
    model.trim().length > 0
  );
}

const VERBATIM_OVERLAY_KEYS = [
  "training_name",
  "training_description",
  "training_keywords",
  "training_objective",
  "training_targeted_sales_skills",
  "buyer_agent_instructions",
  "buyer_prior_knowledge",
  "buyer_agent_initial_tone_and_mood",
  "buyer_agent_first_messages",
  "buyer_agent_success_criteria",
  "salesperson_instructions",
  "salesperson_desired_tone_and_mood",
  "salesperson_desired_behaviors",
  "salesperson_undesired_behaviors",
  "salesperson_success_criteria",
  "salesperson_evaluation_rubric_criteria",
] as const;

/** Completa um verbatim incompleto com /generate e sobrescreve training_* / instruções. */
export function overlayVerbatimOnGenerated(
  generated: Record<string, unknown>,
  verbatim: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...generated };
  for (const key of VERBATIM_OVERLAY_KEYS) {
    if (verbatim[key] != null) out[key] = verbatim[key];
  }
  return out;
}

/**
 * Monta o payload do case_setup/create (contrato legado de produção). Só os campos do
 * Input: `successful_sale_dialogues_examples`/`unsuccessful_…` não fazem parte dele
 * (OpenAPI de PROD, 10/11/2026) e não são enviados.
 */
function buildProdCaseSetupCreate(
  g: Record<string, unknown>,
  contextId: number,
  callContextTypeId: number | undefined,
  userGroupId: number | null,
): Record<string, unknown> {
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const voiceRaw = Number(g.persona_voice_id);
  const persona_voice_id = Number.isInteger(voiceRaw) && voiceRaw > 0 ? voiceRaw : 1;

  return {
    context_id: contextId,
    ...(callContextTypeId != null && { call_context_type_id: callContextTypeId }),
    training_name: g.training_name,
    training_description: g.training_description,
    training_keywords: str(g.training_keywords),
    training_objective: g.training_objective,
    training_targeted_sales_skills: g.training_targeted_sales_skills ?? [],
    scenario_difficulty_level: g.scenario_difficulty_level,
    buyer_agent_instructions: arr(g.buyer_agent_instructions),
    buyer_prior_knowledge: arr(g.buyer_prior_knowledge),
    buyer_agent_initial_tone_and_mood: str(g.buyer_agent_initial_tone_and_mood),
    buyer_agent_first_messages: arr(g.buyer_agent_first_messages),
    buyer_agent_success_criteria: arr(g.buyer_agent_success_criteria),
    salesperson_instructions: arr(g.salesperson_instructions),
    salesperson_desired_tone_and_mood: str(g.salesperson_desired_tone_and_mood),
    salesperson_desired_behaviors: arr(g.salesperson_desired_behaviors),
    salesperson_undesired_behaviors: arr(g.salesperson_undesired_behaviors),
    salesperson_success_criteria: arr(g.salesperson_success_criteria),
    salesperson_evaluation_rubric_criteria: arr(g.salesperson_evaluation_rubric_criteria),
    company_profile: g.company_profile,
    persona_profile: g.persona_profile,
    persona_voice_id,
    persona_voice_model_id: g.persona_voice_model_id ?? null,
    ...(userGroupId != null ? { user_group_id: userGroupId } : {}),
  };
}

function buildHmlCaseSetupCreate(
  g: Record<string, unknown>,
  contextId: number,
  callContextTypeId: number | undefined,
  userGroupId: number | null,
): Record<string, unknown> {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const resolvedCallContext =
    typeof callContextTypeId === "number"
      ? callContextTypeId
      : typeof g.call_context_type_id === "number"
        ? g.call_context_type_id
        : null;
  if (resolvedCallContext == null) {
    throw new PerfectingError(422, "case_setup/create HML exige call_context_type_id");
  }

  const voiceRaw = Number(g.persona_voice_id);
  if (!Number.isInteger(voiceRaw) || voiceRaw <= 0) {
    throw new PerfectingError(422, "case_setup/create HML exige persona_voice_id");
  }

  const model =
    typeof g.persona_voice_model_id === "string" ? g.persona_voice_model_id.trim() : "";
  if (!model) {
    throw new PerfectingError(422, "case_setup/create HML exige persona_voice_model_id");
  }

  const company_profile = asObject(g.company_profile);
  const persona_profile = asObject(g.persona_profile);
  if (!company_profile) {
    throw new PerfectingError(422, "case_setup/create HML exige company_profile objeto");
  }
  if (!persona_profile) {
    throw new PerfectingError(422, "case_setup/create HML exige persona_profile objeto");
  }

  return {
    context_id: contextId,
    call_context_type_id: resolvedCallContext,
    training_name: g.training_name,
    training_description: g.training_description,
    training_keywords: str(g.training_keywords),
    training_objective: g.training_objective,
    training_targeted_sales_skills: asStringList(g.training_targeted_sales_skills),
    scenario_difficulty_level: g.scenario_difficulty_level,
    buyer_agent_instructions: normalizeBuyerInstructions(g.buyer_agent_instructions),
    buyer_prior_knowledge: asStringList(g.buyer_prior_knowledge),
    buyer_agent_initial_tone_and_mood: str(g.buyer_agent_initial_tone_and_mood),
    buyer_agent_first_messages: asStringList(g.buyer_agent_first_messages),
    buyer_agent_success_criteria: asStringList(g.buyer_agent_success_criteria),
    salesperson_instructions: asStringList(g.salesperson_instructions),
    salesperson_desired_tone_and_mood: str(g.salesperson_desired_tone_and_mood),
    salesperson_desired_behaviors: asStringList(g.salesperson_desired_behaviors),
    salesperson_undesired_behaviors: asStringList(g.salesperson_undesired_behaviors),
    salesperson_success_criteria: asStringList(g.salesperson_success_criteria),
    salesperson_evaluation_rubric_criteria: asStringList(g.salesperson_evaluation_rubric_criteria),
    company_profile,
    persona_profile,
    persona_voice_id: voiceRaw,
    persona_voice_model_id: model,
    ...(userGroupId != null ? { user_group_id: userGroupId } : {}),
  };
}

export interface CaseSetupCreateOptions {
  /** undefined → omite o param (API usa default = true). */
  generateCasePrompt?: boolean;
  /**
   * Metodologias a vincular no ato da criação. Sem vínculo, o conteúdo por
   * etapa sai vazio e o roleplay nasce sem "# Conhecimento de Background".
   * ⚠️ A API valida os ids ANTES de escrever: id inexistente = 404 e nenhum
   * roleplay criado. Por isso só entram ids resolvidos no próprio ambiente.
   */
  methodologyIds?: number[];
  /** Mesmo nível das objeções do material — senão elas nunca chegam ao comprador. */
  difficultyLevelId?: number;
}

/** Acrescenta ao payload do create o que o contrato legado aceita mas não exige. */
export function applyCaseSetupExtras(
  payload: Record<string, unknown>,
  options: CaseSetupCreateOptions,
): Record<string, unknown> {
  return {
    ...payload,
    ...(options.methodologyIds && options.methodologyIds.length > 0
      ? { methodology_ids: options.methodologyIds }
      : {}),
    ...(options.difficultyLevelId != null
      ? { difficulty_level_id: options.difficultyLevelId }
      : {}),
  };
}

/**
 * O payload exato que o `case_setup/create` recebe. Separado do POST para quem envia
 * conferir ANTES (nome repetido no contexto, primeira fala ausente) e registrar o nome
 * enviado — ver `createCaseSetup`.
 */
export function buildCaseSetupCreatePayload(
  env: PerfectingEnv,
  generated: Record<string, unknown>,
  contextId: number,
  callContextTypeId: number | undefined,
  userGroupId: number | null,
  options: CaseSetupCreateOptions = {},
): Record<string, unknown> {
  const base =
    env === "hml"
      ? buildHmlCaseSetupCreate(generated, contextId, callContextTypeId, userGroupId)
      : buildProdCaseSetupCreate(generated, contextId, callContextTypeId, userGroupId);
  return applyCaseSetupExtras(base, options);
}

/**
 * SEM retry, de propósito. O backend (`s32_case_setup_crud.py`, Create) faz commit do
 * roleplay e só depois gera o prompt (IA) e cria o agente de voz; a chamada leva
 * minutos. Um 502/504 do gateway ou uma queda de conexão no meio chega aqui com a
 * linha já gravada — repetir criava um segundo roleplay (ou batia em `_case_setup_uc`
 * e devolvia 500). Quem chama trata a falha procurando o roleplay pelo nome.
 */
export async function createCaseSetup(
  env: PerfectingEnv,
  token: string,
  generated: Record<string, unknown>,
  contextId: number,
  callContextTypeId: number | undefined,
  userGroupId: number | null,
  options: CaseSetupCreateOptions = {},
): Promise<{ id: number; elevenlabs_agent_id: string | null }> {
  const payload = buildCaseSetupCreatePayload(env, generated, contextId, callContextTypeId, userGroupId, options);
  const { generateCasePrompt } = options;
  // undefined → omite o param (API usa default = true), igual aos exports normais.
  // true/false → envia explícito (usado p/ isolar o crash de geração de prompt).
  const url =
    generateCasePrompt === undefined
      ? `${rp(env)}/case_setup/create`
      : `${rp(env)}/case_setup/create?generate_case_prompt=${generateCasePrompt}`;
  const data = await sendJson<{ id?: number; elevenlabs_agent_id?: string }>(
    "POST",
    url,
    token,
    payload,
    0,
  );
  if (typeof data.id !== "number") throw new PerfectingError(502, "case_setup/create sem id");
  return { id: data.id, elevenlabs_agent_id: data.elevenlabs_agent_id ?? null };
}

// ── Playbooks ─────────────────────────────────────────────────────────────

export interface Playbook {
  id: number;
  name: string;
  playbook_status_id: number | null;
  /**
   * `roleplay` | `ride_along`. PROD não publica o campo (`PlaybookModelPydanticSchema`
   * do OpenAPI de 10/11/2026 não o tem; chega com o Field): ausente = roleplay.
   */
  destination: string | null;
}

/**
 * Playbook que gera roleplays. Os de Ride Along (Field) não têm o que implementar aqui.
 * Sem `destination` (PROD hoje) o playbook conta como de roleplay — não trocar o
 * fallback: em PROD a lista ficaria vazia.
 */
export function isRoleplayPlaybook(p: { destination?: string | null }): boolean {
  const d = typeof p.destination === "string" ? p.destination.trim().toLowerCase() : "";
  return d === "" || d === "roleplay";
}

export interface PlaybookCallType {
  id: number;
  name: string;
  description: string | null;
  order: number | null;
  call_context_type_id: number | null;
}

async function getJson<T>(url: string, token: string, timeoutMs?: number): Promise<T> {
  const res = await fetchWithTimeout(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  }, timeoutMs);
  const raw = await res.text().catch(() => "");
  let data: unknown = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = { raw };
    }
  }
  if (!res.ok) throw new PerfectingError(res.status, data ?? raw);
  return data as T;
}

/** Playbooks da org do token (sem organization_id: o gestor só enxerga a própria). */
export async function listPlaybooks(env: PerfectingEnv, token: string): Promise<Playbook[]> {
  const data = await getJson<unknown>(`${rp(env)}/playbook/list`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === "object")
    .filter((p) => typeof p.id === "number")
    .map((p) => ({
      id: p.id as number,
      name: typeof p.name === "string" ? p.name : `Playbook ${p.id}`,
      playbook_status_id:
        typeof p.playbook_status_id === "number" ? p.playbook_status_id : null,
      destination: typeof p.destination === "string" ? p.destination : null,
    }));
}

/** Etapas do playbook — cada uma vira UM roleplay na implementação. Ordenadas. */
export async function listPlaybookCallTypes(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  opts: RequestTimeoutOptions = {},
): Promise<PlaybookCallType[]> {
  const data = await getJson<unknown>(
    `${rp(env)}/playbook_${playbookId}/call_types`,
    token,
    opts.timeoutMs,
  );
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object")
    .filter((c) => typeof c.id === "number")
    .map((c) => ({
      id: c.id as number,
      name: typeof c.name === "string" ? c.name : `Etapa ${c.id}`,
      description: typeof c.description === "string" ? c.description : null,
      order: typeof c.order === "number" ? c.order : null,
      call_context_type_id:
        typeof c.call_context_type_id === "number" ? c.call_context_type_id : null,
    }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/**
 * Ids dos case_setups de um contexto. Usado para o diff antes/depois da
 * implementação por playbook: o evento `implementation_ready` traz o resultado
 * por etapa, mas NÃO os case_setup_id criados.
 */
export async function listCaseSetupIdsByContext(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<number[]> {
  const data = await getJson<unknown>(`${rp(env)}/case_setup/context_${contextId}/list`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .map((c) => (c as { id?: unknown })?.id)
    .filter((id): id is number => typeof id === "number");
}

export interface Methodology {
  id: number;
  name: string;
  slug: string;
  description: string;
  application_case: string;
}

/** Metodologias disponíveis (públicas + da org). `slug` é derivado do nome, como em call_contexts. */
export async function listMethodologies(
  env: PerfectingEnv,
  token: string,
): Promise<Methodology[]> {
  const data = await getJson<unknown>(`${rp(env)}/methodologies?only_active=true`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .filter((m) => typeof m.id === "number" && typeof m.name === "string")
    .map((m) => ({
      id: m.id as number,
      name: m.name as string,
      slug: slugify(m.name as string),
      description: typeof m.description === "string" ? m.description : "",
      application_case: typeof m.application_case === "string" ? m.application_case : "",
    }));
}

/** Etapas da metodologia, na ordem do catálogo (a ordem da conversa). */
export async function listMethodologySteps(
  env: PerfectingEnv,
  token: string,
  methodologyId: number,
): Promise<Array<{ id: number; name: string; order: number | null }>> {
  const data = await getJson<unknown>(`${rp(env)}/methodologies/${methodologyId}/steps`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({
      id: r.id as number,
      name: String(r.name ?? ""),
      order: typeof r.order === "number" ? r.order : null,
    }));
}

/** Acha a metodologia pelo slug (derivado do nome, como em call_contexts). */
export function matchMethodologySlug(
  items: Methodology[],
  slug: string | null | undefined,
): Methodology | undefined {
  if (!slug || !slug.trim()) return undefined;
  const target = slugify(slug.trim());
  return items.find((m) => m.slug === target);
}

/**
 * Slug da metodologia → id NO AMBIENTE DE DESTINO.
 *
 * Guardamos slug e não id porque o id não é portável entre HML e PROD, e um id
 * inexistente derruba o case_setup/create inteiro com 404 (a API valida as
 * metodologias antes de escrever qualquer coisa). Não achou → undefined, e quem
 * chama segue sem vincular (o fechamento tenta de novo depois).
 */
export async function resolveMethodologyId(
  env: PerfectingEnv,
  token: string,
  slug: string | null | undefined,
): Promise<number | undefined> {
  if (!slug || !slug.trim()) return undefined;
  const items = await listMethodologies(env, token);
  return matchMethodologySlug(items, slug)?.id;
}

/** Metodologias já vinculadas a um roleplay. O gate não tem flag pra isso. */
export async function listCaseSetupMethodologies(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Array<{ id: number; name: string | null }>> {
  const data = await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/methodologies`, token);
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .filter((m) => typeof m.id === "number")
    .map((m) => ({ id: m.id as number, name: typeof m.name === "string" ? m.name : null }));
}

/**
 * Vincula metodologias a um roleplay já criado. SUBSTITUI o conjunto inteiro
 * (manda os ids que devem ficar), e lista vazia é recusada pela API.
 * Determinístico, sem IA — por isso mantém o retry padrão.
 */
export async function setCaseSetupMethodologies(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  methodologyIds: number[],
): Promise<void> {
  if (methodologyIds.length === 0) {
    throw new PerfectingError(422, "methodologies PUT exige ao menos uma metodologia");
  }
  await putJson(`${rp(env)}/case_setup_${caseSetupId}/methodologies`, token, {
    methodology_ids: methodologyIds,
  });
}

// ── Fechamento do roleplay: rubricas, conteúdo por etapa e gate ────────────

/** Rubricas de avaliação já cadastradas no roleplay (leitura barata do fechamento). */
export async function listCaseSetupRubrics(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Array<{ id: number }>> {
  const data = await getJson<unknown>(
    `${rp(env)}/case_setup_${caseSetupId}/feedback_rubrics`,
    token,
  );
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object")
    .filter((r) => typeof r.id === "number")
    .map((r) => ({ id: r.id as number }));
}

/**
 * Gera as rubricas do roleplay. São a primeira fonte do "# Comportamento" e do
 * feedback da call — o case_setup/create não cria nenhuma.
 * `overwrite: false` pula a categoria que já tem rubrica, então rechamar é barato.
 * Sem retry: é geração com IA.
 */
export function generateCaseSetupRubrics(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  opts: { rubricType?: "seller" | "roleplay" | "both"; overwrite?: boolean } = {},
): Promise<Record<string, unknown>> {
  return sendJson(
    "POST",
    `${rp(env)}/case_setup_${caseSetupId}/feedback_rubrics/generate`,
    token,
    { rubric_type: opts.rubricType ?? "both", overwrite: opts.overwrite ?? false },
    0,
  );
}

/** Blocos de conteúdo por etapa já gerados (o "# Conhecimento de Background"). */
export async function listStepKnowledge(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  personaId?: number | null,
): Promise<Array<{ id: number }>> {
  const qs = personaId != null ? `?persona_id=${personaId}` : "";
  const data = await getJson<unknown>(
    `${rp(env)}/case_setup_${caseSetupId}/step_knowledge${qs}`,
    token,
  );
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((k): k is Record<string, unknown> => Boolean(k) && typeof k === "object")
    .filter((k) => typeof k.id === "number")
    .map((k) => ({ id: k.id as number }));
}

export interface StepKnowledgeResult {
  case_setup_id: number | null;
  status: string | null;
  skip_reason: string | null;
  items_created: number;
}

export interface StepKnowledgeOutput {
  case_setups_processed: number;
  case_setups_skipped: number;
  items_generated: number;
  results: StepKnowledgeResult[];
}

/**
 * Conteúdo por etapa (equivale ao passo S3 do ciclo unitário da Perfecting).
 *
 * ⚠️ É o passo LENTO: roda `nº de personas do contexto × (nº de etapas + 1)`
 * chamadas de IA EM SÉRIE, sem paralelismo do lado deles — costuma estourar o
 * wall clock da Edge Function enquanto a Perfecting continua trabalhando. Por
 * isso: sem retry aqui, e quem chama reconcilia depois por listStepKnowledge.
 *
 * Só produz conteúdo com metodologia vinculada E persona no contexto; senão
 * devolve 200 com items_generated 0 (sucesso vazio) e o motivo em skip_reason.
 * Rechamar com conteúdo existente devolve `already_has_items` sem gastar IA.
 */
export async function generateStepKnowledge(
  env: PerfectingEnv,
  token: string,
  caseSetupIds: number[],
  opts: { overwrite?: boolean } = {},
): Promise<StepKnowledgeOutput> {
  const data = await sendJson<Record<string, unknown>>(
    "POST",
    `${rp(env)}/case_setup/step_knowledge/generate`,
    token,
    { case_setup_ids: caseSetupIds, overwrite: opts.overwrite ?? false },
    0,
  );
  const rawResults = Array.isArray(data.results) ? data.results : [];
  return {
    case_setups_processed: typeof data.case_setups_processed === "number"
      ? data.case_setups_processed
      : 0,
    case_setups_skipped: typeof data.case_setups_skipped === "number"
      ? data.case_setups_skipped
      : 0,
    items_generated: typeof data.items_generated === "number" ? data.items_generated : 0,
    results: rawResults
      .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object")
      .map((r) => ({
        case_setup_id: typeof r.case_setup_id === "number" ? r.case_setup_id : null,
        status: typeof r.status === "string" ? r.status : null,
        skip_reason: typeof r.skip_reason === "string" ? r.skip_reason : null,
        items_created: typeof r.items_created === "number" ? r.items_created : 0,
      })),
  };
}

/**
 * O prompt que o comprador vai usar, REMONTADO na hora pela Perfecting, com as
 * flags do que entrou nele. É o gate do envio: `cases_setup.case_prompt` (a
 * coluna persistida) não serve, porque a call nem a lê.
 *
 * ⚠️ Todas as flags (menos has_persona_company/has_tone) vêm false quando não há
 * persona resolvível — por isso has_persona é a primeira coisa a checar.
 */
export interface RolePlayPromptGate {
  case_setup_id: number;
  prompt: string;
  has_persona: boolean;
  has_persona_company: boolean;
  has_tone: boolean;
  has_behavior_guidance: boolean;
  has_prior_knowledge: boolean;
  has_conversation_history: boolean;
  has_knowledge_blocks: boolean;
  has_objections: boolean;
  has_difficulty_level: boolean;
  persona_randomly_selected: boolean;
}

export async function getRolePlayPrompt(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<RolePlayPromptGate> {
  const data = await getJson<Record<string, unknown>>(
    `${rps(env)}/role_play_prompt?case_setup_id=${caseSetupId}`,
    token,
  );
  const flag = (key: string) => data[key] === true;
  return {
    case_setup_id: typeof data.case_setup_id === "number" ? data.case_setup_id : caseSetupId,
    prompt: typeof data.prompt === "string" ? data.prompt : "",
    has_persona: flag("has_persona"),
    has_persona_company: flag("has_persona_company"),
    has_tone: flag("has_tone"),
    has_behavior_guidance: flag("has_behavior_guidance"),
    has_prior_knowledge: flag("has_prior_knowledge"),
    has_conversation_history: flag("has_conversation_history"),
    has_knowledge_blocks: flag("has_knowledge_blocks"),
    has_objections: flag("has_objections"),
    has_difficulty_level: flag("has_difficulty_level"),
    persona_randomly_selected: flag("persona_randomly_selected"),
  };
}

// ── Criação da definição de um playbook na conta de destino ────────────────

export async function createPlaybook(
  env: PerfectingEnv,
  token: string,
  name: string,
): Promise<number> {
  const data = await postJson<{ id?: number }>(`${rp(env)}/playbook/create`, token, { name });
  if (typeof data.id !== "number") throw new PerfectingError(502, "playbook/create sem id");
  return data.id;
}

/**
 * Se o playbook ainda existe na conta. Os ids de `export_run` e da ponte
 * `playbook_perfecting_ids` vencem quando alguém apaga o playbook na Perfecting:
 * retomar em cima deles dá 404 em toda etapa, e a ponte recusa o reenvio para sempre.
 */
export async function perfectingPlaybookExists(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
): Promise<boolean> {
  try {
    await getJson(`${rp(env)}/playbook_${playbookId}`, token);
    return true;
  } catch (e) {
    if (e instanceof PerfectingError && e.status === 404) return false;
    throw e;
  }
}

export interface PlaybookCallTypeInput {
  name: string;
  description: string; // obrigatório na API
  call_context_type_id?: number | null;
  order?: number | null;
  /**
   * Etapa anterior da jornada. Sem ela a Perfecting não sabe o que veio antes e gera o
   * "resumo da chamada anterior" como uma história de primeiro contato inventada — o
   * backend não infere a sequência pela `order`.
   */
  precedent_call_type_id?: number | null;
}

export async function createPlaybookCallType(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  input: PlaybookCallTypeInput,
): Promise<number> {
  const data = await postJson<{ id?: number }>(
    `${rp(env)}/playbook_${playbookId}/call_types`,
    token,
    {
      name: input.name,
      description: input.description,
      ...(input.call_context_type_id != null && {
        call_context_type_id: input.call_context_type_id,
      }),
      ...(input.order != null && { order: input.order }),
      ...(input.precedent_call_type_id != null && {
        precedent_call_type_id: input.precedent_call_type_id,
      }),
    },
  );
  if (typeof data.id !== "number") throw new PerfectingError(502, "call_types sem id");
  return data.id;
}

/** Define (ou limpa, com null) a etapa anterior de uma etapa já criada. */
export async function setPlaybookCallTypePrecedent(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  precedentCallTypeId: number | null,
): Promise<void> {
  await patchJson(`${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}`, token, {
    precedent_call_type_id: precedentCallTypeId,
  });
}

/**
 * Gera com IA as rubricas estruturadas dos blocos de uma etapa. É nelas que a avaliação
 * de uma sessão de playbook se apoia (lidas na hora da sessão, então valem também para
 * roleplays já criados). `overwrite: false` pula blocos que já têm rubrica. Sem retry:
 * é geração com IA e pode levar mais de um minuto.
 */
export async function generatePlaybookCallTypeRubrics(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
): Promise<unknown> {
  return sendJson(
    "POST",
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/feedback_rubrics/generate`,
    token,
    { overwrite: false },
    0,
  );
}

/**
 * Vincula uma metodologia à etapa. Sem isso o Engine de Implementação pode
 * pular a etapa em `validating_methodologies` e a jornada sai vazia.
 */
export async function addPlaybookCallTypeMethodology(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  methodologyId: number,
): Promise<void> {
  await postJson(
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/methodologies/${methodologyId}`,
    token,
    {},
  );
}

export interface PlaybookCallBlockInput {
  name: string;
  description: string; // obrigatório na API
  order?: number | null;
  objective?: string | null;
  sample_questions?: string[];
  what_to_do?: string[];
  what_to_avoid?: string[];
}

export async function createPlaybookCallBlock(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  input: PlaybookCallBlockInput,
): Promise<number> {
  const data = await postJson<{ id?: number }>(
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/call_blocks`,
    token,
    {
      name: input.name,
      description: input.description,
      ...(input.order != null && { order: input.order }),
      ...(input.objective && { objective: input.objective }),
      ...(input.sample_questions?.length && { sample_questions: input.sample_questions }),
      ...(input.what_to_do?.length && { what_to_do: input.what_to_do }),
      ...(input.what_to_avoid?.length && { what_to_avoid: input.what_to_avoid }),
    },
  );
  if (typeof data.id !== "number") throw new PerfectingError(502, "call_blocks sem id");
  return data.id;
}

export interface PlaybookCallBlock {
  id: number;
  name: string;
  description: string | null;
  objective: string | null;
  sample_questions: string[];
  what_to_do: string[];
  what_to_avoid: string[];
  order: number | null;
  /** Subetapa dentro de outra; null na raiz da etapa. */
  parent_call_block_id: number | null;
}

const stringItems = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((w): w is string => typeof w === "string") : [];

export async function listPlaybookCallBlocks(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  opts: RequestTimeoutOptions = {},
): Promise<PlaybookCallBlock[]> {
  const data = await getJson<unknown>(
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/call_blocks`,
    token,
    opts.timeoutMs,
  );
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === "object")
    .filter((b) => typeof b.id === "number")
    .map((b) => ({
      id: b.id as number,
      name: typeof b.name === "string" ? b.name : `Bloco ${b.id}`,
      description: typeof b.description === "string" ? b.description : null,
      objective: typeof b.objective === "string" ? b.objective : null,
      sample_questions: stringItems(b.sample_questions),
      what_to_do: stringItems(b.what_to_do),
      what_to_avoid: stringItems(b.what_to_avoid),
      order: typeof b.order === "number" ? b.order : null,
      parent_call_block_id:
        typeof b.parent_call_block_id === "number" ? b.parent_call_block_id : null,
    }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

// Objeções do CATÁLOGO do playbook (por bloco). Diferente das context-wide: não vão
// para o prompt do comprador — aparecem no painel do vendedor durante a call, como
// sub-opções de cada item do bloco (ver AgentCallDataBuilder no backend). E valem para
// toda implementação desse playbook, de qualquer oferta.

export async function listPlaybookCallBlockObjections(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  callBlockId: number,
): Promise<Array<{ id: number; title: string }>> {
  const data = await getJson<unknown>(
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/call_blocks/${callBlockId}/objections`,
    token,
  );
  const items = Array.isArray(data) ? data : [];
  return items
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
    .filter((o) => typeof o.id === "number")
    .map((o) => ({ id: o.id as number, title: typeof o.title === "string" ? o.title : "" }));
}

/** Quantas rubricas estruturadas o bloco tem (as que a avaliação da sessão usa). */
export async function countPlaybookCallBlockRubrics(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  callBlockId: number,
): Promise<number> {
  const data = await getJson<unknown>(
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/call_blocks/${callBlockId}/feedback_rubrics`,
    token,
  );
  return Array.isArray(data) ? data.length : 0;
}

export interface PlaybookCallBlockObjectionInput {
  objection_type_id: number;
  title: string;
  description?: string | null;
  details?: string | null;
  to_give_in_if?: string | null;
}

export async function createPlaybookCallBlockObjection(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  callTypeId: number,
  callBlockId: number,
  input: PlaybookCallBlockObjectionInput,
): Promise<number | null> {
  // Sem difficulty_level_id: o painel do vendedor lista por bloco sem filtrar nível, e
  // uma cópia por nível apareceria triplicada ali.
  const data = await postJson<{ id?: number }>(
    `${rp(env)}/playbook_${playbookId}/call_types/${callTypeId}/call_blocks/${callBlockId}/objections`,
    token,
    input,
  );
  return typeof data.id === "number" ? data.id : null;
}

/**
 * Abre o stream SSE do Engine de Implementação por Playbook: cria UM case_setup
 * por PlaybookCallType do playbook, ancorado em context_id e, opcionalmente, numa
 * persona.
 *
 * `personaId`:
 *  - informado  → todo case_setup criado nasce travado nessa persona (comportamento
 *    de sempre, usado quando o contexto tem 1 persona só).
 *  - omitido/null → `cases_setup.persona_id` fica NULL em todos: etapa GENÉRICA,
 *    aplicável a qualquer persona do context_id — o vendedor escolhe na hora da
 *    call. É o caminho usado quando o contexto tem mais de uma persona (ver
 *    openPersonaBatchStream); o Ciclo Unitário embutido faz fan-out de conteúdo
 *    por etapa para CADA persona já existente no contexto, então elas precisam
 *    ter sido criadas ANTES de abrir este stream.
 *
 * ⚠️ De propósito fora de postJson/fetchWithTimeout: o job leva minutos (o
 * timeout de 180s mataria o stream) e um retry recriaria a jornada inteira de
 * roleplays. Quem chama trata a queda do stream reconciliando por
 * listCaseSetupIdsByContext — nunca reabrindo.
 *
 * `organization_id` é omitido: a API exige que gestor omita ou informe a própria.
 */
export async function openPlaybookImplementationStream(
  env: PerfectingEnv,
  token: string,
  playbookId: number,
  contextId: number,
  personaId?: number | null,
): Promise<Response> {
  const url = new URL(`${rp(env)}/playbook_${playbookId}/implementation/sse`);
  url.searchParams.set("context_id", String(contextId));
  if (personaId != null) url.searchParams.set("persona_id", String(personaId));

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new PerfectingError(res.status, detail || "implementation/sse sem corpo");
  }
  return res;
}

// ── Dores × portfólio (HML desde 2026-09-25; PROD tem as rotas — OpenAPI de 10/11/2026) ──
// Produtos e dores ficam na OFERTA; a persona liga as dores dela (com a camada de
// revelação) e a postura diante dos produtos. O comprador recebe só as dores e a
// postura — nunca o nome do produto (isolamento feito pelo backend).

async function deleteReq(url: string, token: string): Promise<void> {
  const res = await fetchWithTimeout(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    const raw = await res.text().catch(() => "");
    throw new PerfectingError(res.status, raw || `DELETE ${res.status}`);
  }
}

function records(data: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(data) ? data : []).filter(
    (r): r is Record<string, unknown> => Boolean(r) && typeof r === "object",
  );
}

/** null = o ambiente não tem as rotas de portfólio (404/405): quem chama degrada. */
export async function listOfferProducts(
  env: PerfectingEnv,
  token: string,
  offerId: number,
): Promise<Array<{ id: number; name: string }> | null> {
  try {
    const data = await getJson<unknown>(`${rp(env)}/offer_${offerId}/products`, token);
    return records(data)
      .filter((r) => typeof r.id === "number")
      .map((r) => ({ id: r.id as number, name: String(r.name ?? "") }));
  } catch (e) {
    if (e instanceof PerfectingError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

export async function createOfferProduct(
  env: PerfectingEnv,
  token: string,
  offerId: number,
  input: {
    name: string;
    description?: string | null;
    problem_solved?: string | null;
    key_benefits?: string | null;
    order?: number | null;
  },
): Promise<number> {
  const data = await postJson<{ id?: number }>(`${rp(env)}/offer_${offerId}/products`, token, input);
  if (typeof data.id !== "number") throw new PerfectingError(502, "offer products sem id");
  return data.id;
}

export async function listOfferPains(
  env: PerfectingEnv,
  token: string,
  offerId: number,
): Promise<Array<{ id: number; title: string }>> {
  const data = await getJson<unknown>(`${rp(env)}/offer_${offerId}/pains`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({ id: r.id as number, title: String(r.title ?? "") }));
}

export async function createOfferPain(
  env: PerfectingEnv,
  token: string,
  offerId: number,
  input: { title: string; description?: string | null; offer_product_id?: number | null },
): Promise<number> {
  const data = await postJson<{ id?: number }>(`${rp(env)}/offer_${offerId}/pains`, token, input);
  if (typeof data.id !== "number") throw new PerfectingError(502, "offer pains sem id");
  return data.id;
}

/** Empresas (persona companies) de um contexto — para reusar em vez de recriar. */
export async function listPersonaCompanies(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<Array<{ id: number; slug: string; name: string }>> {
  const data = await getJson<unknown>(`${rp(env)}/persona_company/list?context_id=${contextId}`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({ id: r.id as number, slug: String(r.slug ?? ""), name: String(r.name ?? "") }));
}

export async function createPersonaCompany(
  env: PerfectingEnv,
  token: string,
  input: { slug: string; name: string; context_id: number; company_profile: string },
): Promise<number> {
  const data = await postJson<{ id?: number }>(`${rp(env)}/persona_company/create`, token, input);
  if (typeof data.id !== "number") throw new PerfectingError(502, "persona_company/create sem id");
  return data.id;
}

export interface PersonaPainLinkInput {
  offer_pain_id: number;
  reveal_level: "surface" | "probed" | "hidden";
  persona_specific_detail?: string | null;
}

export interface PersonaProductLinkInput {
  offer_product_id: number;
  buyer_product_stance?: string | null;
}

/**
 * Persona gerada do contexto, já com empresa, nome, dores e produtos. Sem retry:
 * geração com IA sem dedupe (duplicaria a persona).
 */
export async function generateDossierPersona(
  env: PerfectingEnv,
  token: string,
  input: {
    context_id: number;
    persona_company_id?: number | null;
    persona_name?: string | null;
    additional_instructions?: string | null;
    pains?: PersonaPainLinkInput[];
    products?: PersonaProductLinkInput[];
  },
): Promise<{ id: number; name: string | null }> {
  const data = await sendJson<{ persona?: { id?: number; name?: string | null } }>(
    "POST",
    `${rp(env)}/persona/generate_from_context`,
    token,
    input,
    0,
  );
  const id = data.persona?.id;
  if (typeof id !== "number") {
    throw new PerfectingError(502, "persona/generate_from_context sem persona.id");
  }
  return { id, name: data.persona?.name ?? null };
}

/** PUT parcial da persona (o schema é todo opcional). */
export async function updatePersona(
  env: PerfectingEnv,
  token: string,
  personaId: number,
  patch: Record<string, unknown>,
): Promise<void> {
  await putJson(`${rp(env)}/persona_${personaId}`, token, patch);
}

export async function setPersonaPains(
  env: PerfectingEnv,
  token: string,
  personaId: number,
  pains: PersonaPainLinkInput[],
): Promise<void> {
  await putJson(`${rp(env)}/persona_${personaId}/pains`, token, { pains });
}

export async function setPersonaOfferProducts(
  env: PerfectingEnv,
  token: string,
  personaId: number,
  products: PersonaProductLinkInput[],
): Promise<void> {
  await putJson(`${rp(env)}/persona_${personaId}/offer_products`, token, { products });
}

/** PATCH da whitelist do case_setup (nomes, abertura, critérios, nível, tipo de chamada). */
export async function patchCaseSetup(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  patch: Record<string, unknown>,
): Promise<void> {
  await patchJson(`${rp(env)}/case_setup_${caseSetupId}`, token, patch);
}

/** Status escolhido na Criação (`scenario.role_play_status_id`); null = sem status. */
export function roleplayStatusIdFrom(scenario: unknown): number | null {
  const id = Number((scenario as { role_play_status_id?: unknown } | null)?.role_play_status_id);
  return id === 1 || id === 2 || id === 3 ? id : null;
}

/**
 * Põe o status nos roleplays recém-criados. O `case_setup/create` ignora o campo, então
 * vai por PATCH — até lá o roleplay fica sem status, visível para todos. Nunca derruba
 * o envio (o roleplay já existe): a falha volta como aviso, por roleplay.
 */
export async function applyRoleplayStatus(
  env: PerfectingEnv,
  token: string,
  caseSetupIds: number[],
  statusId: number,
): Promise<{ applied: number[]; warnings: string[] }> {
  const applied: number[] = [];
  const warnings: string[] = [];
  for (const id of caseSetupIds) {
    try {
      await patchCaseSetup(env, token, id, { role_play_status_id: statusId });
      applied.push(id);
    } catch (e) {
      const reason = e instanceof PerfectingError ? JSON.stringify(e.detail) : String(e);
      warnings.push(`roleplay ${id} ficou sem status (visível para todos): ${reason}`);
    }
  }
  return { applied, warnings };
}

export async function listFeedbackRubricTypes(
  env: PerfectingEnv,
  token: string,
): Promise<Array<{ id: number; name: string }>> {
  const data = await getJson<unknown>(`${rp(env)}/feedback_rubrics_types`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({ id: r.id as number, name: String(r.name ?? "") }));
}

export async function listCaseSetupRubricsFull(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Array<{ id: number; feedback_rubric_type_id: number; statement: string }>> {
  const data = await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/feedback_rubrics`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({
      id: r.id as number,
      feedback_rubric_type_id: Number(r.feedback_rubric_type_id),
      statement: String(r.statement ?? ""),
    }));
}

export async function createCaseSetupRubric(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  input: { feedback_rubric_type_id: number; statement: string; description?: string | null; tips?: string | null },
): Promise<void> {
  await postJson(`${rp(env)}/case_setup_${caseSetupId}/feedback_rubrics`, token, input);
}

export async function deleteCaseSetupRubric(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  rubricId: number,
): Promise<void> {
  await deleteReq(`${rp(env)}/case_setup_${caseSetupId}/feedback_rubrics/${rubricId}`, token);
}

export interface StepKnowledgeItem {
  id: number;
  title: string;
  persona_id: number | null;
  /** Etapas do catálogo a que o item pertence (uma por metodologia aplicada). */
  methodology_step_ids: number[];
}

export async function listStepKnowledgeItems(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  personaId?: number | null,
): Promise<StepKnowledgeItem[]> {
  const qs = personaId != null ? `?persona_id=${personaId}` : "";
  const data = await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/step_knowledge${qs}`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({
      id: r.id as number,
      title: String(r.title ?? ""),
      persona_id: typeof r.persona_id === "number" ? r.persona_id : null,
      methodology_step_ids: Array.isArray(r.methodology_step_ids)
        ? r.methodology_step_ids.filter((n): n is number => typeof n === "number")
        : [],
    }));
}

export async function patchStepKnowledge(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  itemId: number,
  patch: Record<string, unknown>,
): Promise<void> {
  await patchJson(`${rp(env)}/case_setup_${caseSetupId}/step_knowledge/${itemId}`, token, patch);
}


// ── Ajuste de roleplay já criado (tela "Ajustar roleplay") ─────────────────
// Leituras completas e as rotas de alterar/apagar que o envio não usa. Devolvem os
// registros crus: quem interpreta é `_shared/roleplay-adjust.ts`.

/** Painel da chamada: blocos do playbook (com nome) e etapas irmãs do mesmo contexto. */
export async function getCaseSetupCallPanel(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  personaId?: number | null,
): Promise<Record<string, unknown>> {
  const qs = personaId != null ? `?persona_id=${personaId}` : "";
  const data = await getJson<Record<string, unknown>>(
    `${rp(env)}/case_setup_${caseSetupId}/details_v2${qs}`,
    token,
  );
  const panel = data?.call_panel;
  return panel && typeof panel === "object" ? (panel as Record<string, unknown>) : {};
}

/** Conhecimento por bloco/etapa com todos os campos (prévio, fatos, briefing, abertura). */
export async function listStepKnowledgeFull(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  personaId?: number | null,
): Promise<Array<Record<string, unknown>>> {
  const qs = personaId != null ? `?persona_id=${personaId}` : "";
  return records(await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/step_knowledge${qs}`, token));
}

/** Objeções do próprio roleplay (sem as context-wide), com todos os campos. */
export async function listCaseSetupObjectionsFull(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Array<Record<string, unknown>>> {
  return records(
    await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/objections?include_context_wide=false`, token),
  );
}

export async function listContextObjectionsFull(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<Array<Record<string, unknown>>> {
  return records(await getJson<unknown>(`${rp(env)}/context_${contextId}/objections`, token));
}

/** Onde a objeção mora: no roleplay ou no contexto (as rotas são diferentes). */
export type ObjectionScope = { caseSetupId: number } | { contextId: number };

function objectionBase(env: PerfectingEnv, scope: ObjectionScope): string {
  return "caseSetupId" in scope
    ? `${rp(env)}/case_setup_${scope.caseSetupId}/objections`
    : `${rp(env)}/context_${scope.contextId}/objections`;
}

/** PATCH parcial. Nunca mande `context_id`: a rota do roleplay não o protege. */
export async function patchObjection(
  env: PerfectingEnv,
  token: string,
  scope: ObjectionScope,
  objectionId: number,
  patch: Record<string, unknown>,
): Promise<void> {
  const { context_id: _ignored, ...safe } = patch;
  await patchJson(`${objectionBase(env, scope)}/${objectionId}`, token, safe);
}

export async function deleteObjection(
  env: PerfectingEnv,
  token: string,
  scope: ObjectionScope,
  objectionId: number,
): Promise<void> {
  await deleteReq(`${objectionBase(env, scope)}/${objectionId}`, token);
}

export async function listContextGuardrailsFull(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<Array<Record<string, unknown>>> {
  return records(await getJson<unknown>(`${rp(env)}/context_${contextId}/guardrails`, token));
}

export async function patchContextGuardrail(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  guardrailId: number,
  patch: { name?: string; prompt?: string },
): Promise<void> {
  await patchJson(`${rp(env)}/context_${contextId}/guardrails/${guardrailId}`, token, patch);
}

export async function deleteContextGuardrail(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  guardrailId: number,
): Promise<void> {
  await deleteReq(`${rp(env)}/context_${contextId}/guardrails/${guardrailId}`, token);
}

export function getPersona(
  env: PerfectingEnv,
  token: string,
  personaId: number,
): Promise<Record<string, unknown>> {
  return getJson<Record<string, unknown>>(`${rp(env)}/persona_${personaId}`, token);
}

/** Dores ligadas à persona; null = o ambiente não tem as rotas de portfólio. */
export async function getPersonaPains(
  env: PerfectingEnv,
  token: string,
  personaId: number,
): Promise<Array<Record<string, unknown>> | null> {
  try {
    return records(await getJson<unknown>(`${rp(env)}/persona_${personaId}/pains`, token));
  } catch (e) {
    if (e instanceof PerfectingError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

export async function getPersonaOfferProducts(
  env: PerfectingEnv,
  token: string,
  personaId: number,
): Promise<Array<Record<string, unknown>> | null> {
  try {
    return records(await getJson<unknown>(`${rp(env)}/persona_${personaId}/offer_products`, token));
  } catch (e) {
    if (e instanceof PerfectingError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

/** Catálogo de dores da oferta (para ligar novas dores à persona). */
export async function listOfferPainsFull(
  env: PerfectingEnv,
  token: string,
  offerId: number,
): Promise<Array<Record<string, unknown>> | null> {
  try {
    return records(await getJson<unknown>(`${rp(env)}/offer_${offerId}/pains`, token));
  } catch (e) {
    if (e instanceof PerfectingError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

export async function listOfferProductsFull(
  env: PerfectingEnv,
  token: string,
  offerId: number,
): Promise<Array<Record<string, unknown>> | null> {
  try {
    return records(await getJson<unknown>(`${rp(env)}/offer_${offerId}/products`, token));
  } catch (e) {
    if (e instanceof PerfectingError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

/** Roleplays de um contexto (nome, tipo de chamada, status). */
export async function listCaseSetupsByContextFull(
  env: PerfectingEnv,
  token: string,
  contextId: number,
): Promise<Array<Record<string, unknown>>> {
  return records(await getJson<unknown>(`${rp(env)}/case_setup/context_${contextId}/list`, token));
}

/** Todos os roleplays da org do token, sem o filtro de visibilidade por status. */
export async function listOrganizationCaseSetups(
  env: PerfectingEnv,
  token: string,
): Promise<Array<Record<string, unknown>>> {
  return records(
    await getJson<unknown>(`${rp(env)}/case_setup/organization/list?apply_visibility_filter=false`, token),
  );
}

/** Ofertas da org do token (id + nome) — o nome é único por organização (`_offer_uc`). */
export async function listOffers(
  env: PerfectingEnv,
  token: string,
): Promise<Array<{ id: number; name: string }>> {
  return records(await getJson<unknown>(`${rp(env)}/offer/list`, token))
    .filter((r) => typeof r.id === "number")
    .map((r) => ({ id: r.id as number, name: String(r.name ?? "") }));
}

// ── Debate (motor 3) ──────────────────────────────────────────────────────
// Escritas do envio de debate (`debate-export.ts`). Criação sem retry: nenhum destes
// endpoints tem dedupe, e um 5xx depois de gravar duplicaria o registro.

/** POST de criação sem retry; devolve o corpo (com `id`). */
export function createOnce<T = { id?: number }>(
  env: PerfectingEnv,
  token: string,
  path: string,
  body: unknown,
): Promise<T> {
  return sendJson<T>("POST", `${rp(env)}${path}`, token, body, 0);
}

/** `case_setup/create` com payload pronto (sem os builders legados de venda). */
export async function createCaseSetupRaw(
  env: PerfectingEnv,
  token: string,
  payload: Record<string, unknown>,
  generateCasePrompt: boolean,
): Promise<number> {
  const data = await sendJson<{ id?: number }>(
    "POST",
    `${rp(env)}/case_setup/create?generate_case_prompt=${generateCasePrompt}`,
    token,
    payload,
    0,
  );
  if (typeof data.id !== "number") throw new PerfectingError(502, "case_setup/create sem id");
  return data.id;
}

/**
 * Merge parcial no case_setup pelo PUT (`?generate_case_prompt=false` vai explícito; em
 * PROD já é o default do PUT, que não regenera o prompt). É por aqui que entram o motor e a persona.
 */
export async function putCaseSetupFields(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  fields: Record<string, unknown>,
): Promise<void> {
  await putJson(`${rp(env)}/case_setup_${caseSetupId}?generate_case_prompt=false`, token, fields);
}

export async function putCaseSetupFeedbackConfig(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  config: Record<string, unknown>,
): Promise<void> {
  await putJson(`${rp(env)}/case_setup_${caseSetupId}/feedback_processing_config`, token, config);
}

/** Vozes v1 (catálogo do case_setup). Rota pública em `/data_objects`. */
export async function listVoicesV1(
  env: PerfectingEnv,
  token: string,
): Promise<Array<{ id: number; gender_id: number | null; voice_model_id: string }>> {
  const data = await getJson<unknown>(`${apiBase(env)}/data_objects/persona_voices`, token);
  return records(data)
    .filter((v) => typeof v.id === "number" && typeof v.voice_model_id === "string")
    .map((v) => ({
      id: v.id as number,
      gender_id: typeof v.gender_id === "number" ? v.gender_id : null,
      voice_model_id: v.voice_model_id as string,
    }));
}

/** Vozes v2 (as da persona). Rota de superadmin: o token do "entrar como" serve. */
export async function listPersonaVoicesV2(
  env: PerfectingEnv,
  token: string,
): Promise<Array<{ id: number; gender_id: number | null; age_group_id: number | null }>> {
  const data = await getJson<unknown>(`${apiBase(env)}/superadmin/persona-voices-v2`, token);
  return records(data)
    .filter((v) => typeof v.id === "number")
    .map((v) => ({
      id: v.id as number,
      gender_id: typeof v.gender_id === "number" ? v.gender_id : null,
      age_group_id: typeof v.age_group_id === "number" ? v.age_group_id : null,
    }));
}

export async function listPersonaAvatars(
  env: PerfectingEnv,
  token: string,
): Promise<Array<{ id: number; gender_id: number | null; age_group_id: number | null; is_active: boolean }>> {
  const data = await getJson<unknown>(`${apiBase(env)}/superadmin/persona-avatars`, token);
  return records(data)
    .filter((a) => typeof a.id === "number")
    .map((a) => ({
      id: a.id as number,
      gender_id: typeof a.gender_id === "number" ? a.gender_id : null,
      age_group_id: typeof a.age_group_id === "number" ? a.age_group_id : null,
      is_active: a.is_active !== false,
    }));
}

export async function listAvatarVoiceLinks(
  env: PerfectingEnv,
  token: string,
  avatarId: number,
): Promise<Array<{ persona_avatar_id: number; persona_voice_v2_id: number }>> {
  const data = await getJson<unknown>(`${apiBase(env)}/superadmin/persona-avatars/${avatarId}/voices`, token);
  return records(data)
    .filter((l) => typeof l.persona_voice_v2_id === "number")
    .map((l) => ({ persona_avatar_id: avatarId, persona_voice_v2_id: l.persona_voice_v2_id as number }));
}

/** Conteúdo por etapa já gravado, com o vínculo de etapa (para conferir o POST). */
export async function listStepKnowledgeLinks(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
): Promise<Array<{ id: number; title: string; methodology_step_ids: number[] }>> {
  const data = await getJson<unknown>(`${rp(env)}/case_setup_${caseSetupId}/step_knowledge`, token);
  return records(data)
    .filter((r) => typeof r.id === "number")
    .map((r) => ({
      id: r.id as number,
      title: String(r.title ?? ""),
      methodology_step_ids: Array.isArray(r.methodology_step_ids)
        ? r.methodology_step_ids.filter((n): n is number => typeof n === "number")
        : [],
    }));
}

// ── Cadastro de debates (`debates.debate_meta`) ─────────────────────────
// É o que faz um roleplay de debate aparecer num tema da estante do app de Debates.
// Rotas de superadmin: servem o token do superadmin e o do "entrar como".

/** Cadastros de debate de uma organização (todos os livros, ou só um). */
export async function listDebateMeta(
  env: PerfectingEnv,
  token: string,
  filter: { organizationId: number; bookSlug?: string | null },
): Promise<unknown> {
  const params = new URLSearchParams({ organization_id: String(filter.organizationId) });
  if (filter.bookSlug) params.set("book_slug", filter.bookSlug);
  return await getJson<unknown>(`${apiBase(env)}/superadmin/debates/meta?${params}`, token);
}

/**
 * Grava o cadastro de um roleplay de debate. O PUT substitui o cadastro inteiro, e
 * `published` é obrigatório lá: quem chama manda sempre o corpo completo. Publicar é
 * recusado (400/409) se o roleplay não tiver persona fixa, agente de voz e uma única
 * metodologia, ou se o lado daquele tema já tiver outro roleplay publicado.
 */
export async function putDebateMeta(
  env: PerfectingEnv,
  token: string,
  caseSetupId: number,
  body: {
    book_slug: string;
    theme_key: string;
    motion: string;
    student_side: "ataque" | "defesa";
    bncc_codes: string[];
    published: boolean;
  },
): Promise<unknown> {
  return await putJson<unknown>(`${apiBase(env)}/superadmin/debates/meta/${caseSetupId}`, token, body);
}
