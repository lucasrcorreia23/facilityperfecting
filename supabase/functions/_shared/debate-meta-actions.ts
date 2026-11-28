/**
 * As três ações da função `debate-meta` (`list`, `set_published`, `register`), sem rede
 * e sem imports de runtime: quem chama (`debate-meta/index.ts`) entra com a conta já
 * resolvida e injeta as chamadas à Perfecting. Separado do `index.ts` só para poder ser
 * testado (o `index.ts` importa `jsr:` e `Deno`, que o vitest não carrega).
 *
 * O que cada ação faz e por quê: comentário do `debate-meta/index.ts`.
 */
import { debateMetaIssues, type DebateMetaPayload, parseDebateMetaItems } from "./debate-catalog.ts";

export interface DebateMetaDeps {
  /** `GET /superadmin/debates/meta` (token de superadmin). */
  listDebateMeta: (filter: { organizationId: number; bookSlug?: string | null }) => Promise<unknown>;
  /** `PUT /superadmin/debates/meta/{case_setup_id}` (token de superadmin). */
  putDebateMeta: (caseSetupId: number, payload: DebateMetaPayload) => Promise<unknown>;
  /**
   * Roleplays da própria conta, lidos com o gestor dela. Só é chamado no `register`,
   * depois de o corpo passar na validação (é aqui que acontece o "entrar como").
   */
  listOwnCaseSetups: () => Promise<Array<Record<string, unknown>>>;
}

export interface DebateMetaResponse {
  status: number;
  body: unknown;
}

const reply = (body: unknown, status = 200): DebateMetaResponse => ({ status, body });

/** `orgId` vem da conexão, nunca do corpo. Erros das chamadas injetadas sobem para quem chama. */
export async function runDebateMetaAction(
  action: string,
  // deno-lint-ignore no-explicit-any
  body: any,
  orgId: number,
  deps: DebateMetaDeps,
): Promise<DebateMetaResponse> {
  if (action === "list") {
    const bookSlug = typeof body.bookSlug === "string" && body.bookSlug ? body.bookSlug : null;
    const items = parseDebateMetaItems(await deps.listDebateMeta({ organizationId: orgId, bookSlug }));
    return reply({ ok: true, items });
  }

  // Número, ou texto só de dígitos. Sem isso `Number(true)` virava 1 e `Number([310])`, 310.
  const rawId = body.caseSetupId;
  const caseSetupId = typeof rawId === "number"
    ? rawId
    : typeof rawId === "string" && /^\d+$/.test(rawId.trim())
      ? Number(rawId.trim())
      : NaN;
  if (!Number.isInteger(caseSetupId) || caseSetupId <= 0) {
    return reply({ ok: false, error: "roleplay inválido" }, 400);
  }

  if (action === "set_published") {
    if (typeof body.published !== "boolean") return reply({ ok: false, error: "diga se publica ou despublica" }, 400);
    const current = parseDebateMetaItems(await deps.listDebateMeta({ organizationId: orgId }))
      .find((i) => i.case_setup_id === caseSetupId);
    if (!current) {
      return reply({ ok: false, error: `o roleplay ${caseSetupId} não tem cadastro de debate nesta conta` }, 404);
    }
    const payload: DebateMetaPayload = {
      book_slug: current.book_slug,
      theme_key: current.theme_key,
      motion: current.motion,
      student_side: current.student_side,
      bncc_codes: current.bncc_codes,
      published: body.published,
    };
    const saved = parseDebateMetaItems([await deps.putDebateMeta(caseSetupId, payload)])[0] ?? null;
    return reply({ ok: true, item: saved });
  }

  if (action === "register") {
    const p = (body.payload ?? {}) as Record<string, unknown>;
    const payload: DebateMetaPayload = {
      book_slug: String(p.book_slug ?? "").trim(),
      theme_key: String(p.theme_key ?? "").trim(),
      motion: String(p.motion ?? "").trim(),
      student_side: p.student_side === "defesa" ? "defesa" : "ataque",
      bncc_codes: Array.isArray(p.bncc_codes) ? p.bncc_codes.map((c) => String(c ?? "").trim()).filter(Boolean) : [],
      // Registrar nunca publica: publicar é sempre o `set_published`, com confirmação na tela.
      published: false,
    };
    if (p.student_side !== "ataque" && p.student_side !== "defesa") {
      return reply({ ok: false, error: "lado do aluno inválido" }, 400);
    }
    const issues = debateMetaIssues(payload);
    if (issues.length > 0) return reply({ ok: false, error: { message: "cadastro inválido", issues } }, 422);
    // O PUT grava o cadastro na organização DONA do roleplay, seja ela qual for. Antes de
    // gravar, confere pela lista da própria conta (com o gestor dela) que o roleplay é dela.
    const own = (await deps.listOwnCaseSetups()).some((c) => Number(c.id) === caseSetupId);
    if (!own) {
      return reply({ ok: false, error: `o roleplay ${caseSetupId} não é desta conta: nada foi gravado` }, 404);
    }
    const saved = parseDebateMetaItems([await deps.putDebateMeta(caseSetupId, payload)])[0] ?? null;
    return reply({ ok: true, item: saved });
  }

  return reply({ ok: false, error: `ação desconhecida: ${action}` }, 400);
}
