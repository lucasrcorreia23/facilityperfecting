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
import { runDebateMetaAction } from "../_shared/debate-meta-actions.ts";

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
    // Corpo `null` ou que não é objeto vira `{}`: a ação padrão responde 400, não 500.
    const parsed = await req.json().catch(() => ({}));
    const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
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

    const result = await runDebateMetaAction(action, body, orgId, {
      listDebateMeta: (filter) => listDebateMeta(env, token, filter),
      putDebateMeta: (caseSetupId, payload) => putDebateMeta(env, token, caseSetupId, payload),
      listOwnCaseSetups: async () => {
        const { token: orgToken } = await authenticateConnection(connection);
        return listOrganizationCaseSetups(env, orgToken);
      },
    });
    return json(result.body, result.status);
  } catch (e) {
    if (e instanceof PerfectingError) {
      return json({ ok: false, error: { status: e.status, detail: e.detail } }, e.status >= 400 && e.status < 500 ? e.status : 502);
    }
    return json({ ok: false, error: { message: String(e) } }, 500);
  }
});
