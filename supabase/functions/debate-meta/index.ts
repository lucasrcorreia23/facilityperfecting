import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders, json } from "../_shared/cors.ts";
import { requireUser } from "../_shared/auth.ts";
import { authenticateConnection } from "../_shared/destination.ts";
import {
  listDebateMeta,
  listOrganizationCaseSetups,
  loginSuperadmin,
  parsePerfectingEnv,
  PerfectingError,
  putDebateMeta,
} from "../_shared/perfecting.ts";
import { debateMetaIssues, type DebateMetaPayload, parseDebateMetaItems } from "../_shared/debate-catalog.ts";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

/**
 * Catálogo de debates de uma conta (`debates.debate_meta` na Perfecting): o que liga um
 * roleplay de debate a um tema da estante do app de Debates.
 *
 *  - `list`: os cadastros da organização da conexão (de um livro, se `bookSlug` vier).
 *    É a fonte do quadro de calibragem: vale o que está na conta, não o que o Facility
 *    lembra, porque cada pessoa só enxerga os próprios rascunhos aqui.
 *  - `set_published`: publica ou despublica um cadastro que já existe. O PUT da
 *    Perfecting substitui o cadastro inteiro, então os outros campos são relidos da
 *    conta na hora; nada vem da tela além do id e do sim/não.
 *  - `register`: grava o cadastro (despublicado) de um roleplay de debate que já está
 *    na conta. Serve para o que foi enviado antes desta função existir, ou quando o
 *    cadastro falhou no fim do envio.
 *
 * As rotas são de superadmin e a organização sai da conexão, nunca do corpo: não dá
 * para ler nem mexer no catálogo de uma conta que não seja a escolhida na tela.
 */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const denied = await requireUser(req);
  if (denied) return denied;

  try {
    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action : "list";
    const connectionId = typeof body.connectionId === "string" ? body.connectionId : "";
    if (!connectionId) return json({ ok: false, error: "escolha a conta" }, 400);

    const { data: connection, error } = await db
      .from("connections")
      .select("id, environment, org_id, target_user_id, default_user_group_id")
      .eq("id", connectionId)
      .single();
    if (error || !connection) return json({ ok: false, error: "conexão não encontrada" }, 404);
    const env = parsePerfectingEnv(connection.environment);
    const orgId = Number(connection.org_id);
    const token = await loginSuperadmin(env);

    if (action === "list") {
      const bookSlug = typeof body.bookSlug === "string" && body.bookSlug ? body.bookSlug : null;
      const items = parseDebateMetaItems(await listDebateMeta(env, token, { organizationId: orgId, bookSlug }));
      return json({ ok: true, items });
    }

    const caseSetupId = Number(body.caseSetupId);
    if (!Number.isInteger(caseSetupId) || caseSetupId <= 0) {
      return json({ ok: false, error: "roleplay inválido" }, 400);
    }

    if (action === "set_published") {
      if (typeof body.published !== "boolean") return json({ ok: false, error: "diga se publica ou despublica" }, 400);
      const current = parseDebateMetaItems(await listDebateMeta(env, token, { organizationId: orgId }))
        .find((i) => i.case_setup_id === caseSetupId);
      if (!current) {
        return json({ ok: false, error: `o roleplay ${caseSetupId} não tem cadastro de debate nesta conta` }, 404);
      }
      const payload: DebateMetaPayload = {
        book_slug: current.book_slug,
        theme_key: current.theme_key,
        motion: current.motion,
        student_side: current.student_side,
        bncc_codes: current.bncc_codes,
        published: body.published,
      };
      const saved = parseDebateMetaItems([await putDebateMeta(env, token, caseSetupId, payload)])[0] ?? null;
      return json({ ok: true, item: saved });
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
        return json({ ok: false, error: "lado do aluno inválido" }, 400);
      }
      const issues = debateMetaIssues(payload);
      if (issues.length > 0) return json({ ok: false, error: { message: "cadastro inválido", issues } }, 422);
      // O PUT grava o cadastro na organização DONA do roleplay, seja ela qual for. Antes de
      // gravar, confere pela lista da própria conta (com o gestor dela) que o roleplay é dela.
      const { token: orgToken } = await authenticateConnection(connection);
      const own = (await listOrganizationCaseSetups(env, orgToken)).some((c) => Number(c.id) === caseSetupId);
      if (!own) {
        return json({ ok: false, error: `o roleplay ${caseSetupId} não é desta conta: nada foi gravado` }, 404);
      }
      const saved = parseDebateMetaItems([await putDebateMeta(env, token, caseSetupId, payload)])[0] ?? null;
      return json({ ok: true, item: saved });
    }

    return json({ ok: false, error: `ação desconhecida: ${action}` }, 400);
  } catch (e) {
    if (e instanceof PerfectingError) {
      return json({ ok: false, error: { status: e.status, detail: e.detail } }, e.status >= 400 && e.status < 500 ? e.status : 502);
    }
    return json({ ok: false, error: { message: String(e) } }, 500);
  }
});
