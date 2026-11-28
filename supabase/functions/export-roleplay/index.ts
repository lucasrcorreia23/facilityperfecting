import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders, json } from "../_shared/cors.ts";
import { requireUser } from "../_shared/auth.ts";
import { authenticateConnection, resolveOfferContext } from "../_shared/destination.ts";
import { invokeFunction } from "../_shared/invoke.ts";
import type { CompletionRun } from "../_shared/roleplay-completion.ts";
import {
  applyDossierToPersona,
  applyPortfolio,
  assertBuyerTextReady,
  createDossierPersona,
  dossierLeakWarnings,
  hasDossier,
  type PortfolioIds,
  type RoleplayDossier,
} from "../_shared/dossier.ts";
import {
  applyContextContent,
  type GuardrailSeed,
  type ObjectionSeed,
} from "../_shared/context-content.ts";
import {
  applyRoleplayStatus,
  buildCaseSetupCreatePayload,
  buildPersonaFromCaseSetup,
  createCaseSetup,
  createPersona,
  DIFFICULTY_LEVEL_IDS,
  difficultyLevelIdFor,
  generateCaseSetup,
  generatePersonaFromContext,
  getCaseSetup,
  getCaseSetupRaw,
  getPersona,
  isHmlCaseSetupComplete,
  listCallContexts,
  listCaseSetupIdsByContext,
  listOrganizationCaseSetups,
  overlayVerbatimOnGenerated,
  type PerfectingEnv,
  PerfectingError,
  profilePersonaInstructions,
  matchCallContextSlug,
  resolveMethodologyId,
  roleplayStatusIdFrom,
  setCaseSetupPersona,
  truncateForApi,
} from "../_shared/perfecting.ts";
import { recordGenerations } from "../_shared/generations.ts";
import { exportDebateDraft } from "../_shared/debate-export.ts";
import { caseSetupCreateIssues } from "../_shared/case-setup-contract.ts";
import {
  adoptableCaseSetup,
  caseSetupPayloadIssues,
  findCaseSetupByName,
  previousCreated,
  type SendCreated,
  startCreated,
  toCaseSetupRefs,
  withCreated,
} from "../_shared/send-progress.ts";
import {
  isStaleSend,
  ROLEPLAY_SEND_STALE_MS,
  SEND_IN_PROGRESS_MESSAGE,
  staleSendError,
} from "../_shared/send-staleness.ts";

const VALID_DIFFICULTIES = new Set(["easy", "medium", "hard"]);

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

/**
 * PROD: persona copiada do comprador do case_setup recém-criado, sem voz, travada
 * nele. Sem persona no contexto o catálogo da org vem vazio e a Perfecting mostra a
 * tela antiga de roleplays.
 *
 * Não cria se outro roleplay do contexto estiver sem persona: o backend sorteia uma
 * persona do contexto a cada chamada desses, e eles passariam a ser atendidos por esta
 * (com o roteiro deste roleplay). Nunca derruba o envio — o case_setup já existe e
 * funciona no formato antigo; a falha volta como aviso.
 */
async function attachProdPersona(
  env: PerfectingEnv,
  token: string,
  contextId: number,
  caseSetupId: number,
  adopted = false,
): Promise<{ personaId: number | null; warning: string | null }> {
  let personaId: number | null = null;
  try {
    // Roleplay retomado de um envio que não terminou: a persona pode já estar travada.
    if (adopted) {
      const own = await getCaseSetup(env, token, caseSetupId);
      if (own.persona_id != null) return { personaId: own.persona_id, warning: null };
    }
    const otherIds = (await listCaseSetupIdsByContext(env, token, contextId)).filter(
      (id) => id !== caseSetupId,
    );
    const unlocked: number[] = [];
    for (const id of otherIds) {
      if ((await getCaseSetup(env, token, id)).persona_id == null) unlocked.push(id);
    }
    if (unlocked.length > 0) {
      return {
        personaId: null,
        warning:
          `persona não criada: o contexto ${contextId} tem roleplays sem persona ` +
          `(${unlocked.join(", ")}), que passariam a ser atendidos por ela`,
      };
    }

    const payload = buildPersonaFromCaseSetup(
      await getCaseSetupRaw(env, token, caseSetupId),
      contextId,
    );
    if (!payload) {
      return { personaId: null, warning: `persona não criada: roleplay ${caseSetupId} sem case_prompt` };
    }
    personaId = (await createPersona(env, token, payload)).id;
    await setCaseSetupPersona(env, token, caseSetupId, personaId);
    return { personaId, warning: null };
  } catch (e) {
    const reason = e instanceof PerfectingError ? JSON.stringify(e.detail) : String(e);
    return {
      personaId,
      warning:
        personaId != null
          ? `persona ${personaId} criada, mas não travada no roleplay ${caseSetupId}: ${reason}`
          : `persona não criada: ${reason}`,
    };
  }
}

/**
 * Exporta um rascunho para a org de destino na Perfecting.
 * Fluxo: superadmin login → login_as_user → offer → context → (persona HML) → case_setup
 * → (persona PROD) → complete-roleplay.
 * Reuso por conexão: pula offer/context se já existe id na ponte. Idempotente.
 *
 * O case_setup/create sozinho não fecha o roleplay: rubricas, conteúdo por etapa e
 * comportamento são outros endpoints (minutos de IA, não cabem aqui). Por isso o
 * rascunho termina em "completing" e quem o marca como exportado — ou incompleto —
 * é o gate da complete-roleplay.
 *
 * `progress.created` é de quem chama e vai sendo gravado no rascunho
 * (`error_detail.created`) a cada id criado: se o envio lança ou a função é
 * encerrada, o registro fica, e o reenvio de um envio que não terminou continua no
 * mesmo roleplay em vez de criar outro (ver send-progress.ts).
 */
async function exportDraft(
  draftId: string,
  progress: { created: SendCreated },
): Promise<{
  caseSetupId: number;
  /** Só no debate: como o tema ficou no catálogo do app de Debates, e os avisos do envio. */
  debateMeta?: "registered" | "failed" | "none";
  warnings?: string[];
}> {
  const { data: draft, error } = await db
    .from("roleplay_drafts")
    .select("*, offers(*), contexts(*), connections(*)")
    .eq("id", draftId)
    .single();
  if (error || !draft) throw new PerfectingError(404, "rascunho não encontrado");

  const connection = draft.connections;
  const isDebate = draft.scenario?.generation_mode === "debate";

  // O que a tentativa anterior deixou na conta — lido logo, antes de qualquer recusa:
  // o catch do lote regrava o error_detail, e um 422 do portão não pode apagar o
  // registro (a pessoa corrige o texto, reenvia, e o envio criaria outro roleplay).
  // Só vale para envio que não terminou (erro, ou "exporting" vencido).
  const previous = previousCreated(
    draft,
    isStaleSend(draft.updated_at, Date.now(), ROLEPLAY_SEND_STALE_MS),
  );
  const created = progress.created;
  Object.assign(created, startCreated(previous, isDebate ? "debate" : "sale"));

  // Antes de qualquer escrita: texto do comprador fora de forma barra o envio (422),
  // para o roleplay nascer pronto em vez de ser corrigido depois (FIESC, 04/11/2026).
  // O mesmo portão recusa o que estoura as colunas de 255 da Perfecting (lá vira um
  // 500 genérico no meio do envio). Debate tem o próprio (`assertDebateReady`).
  const buyerTextWarnings = assertBuyerTextReady(
    hasDossier(draft.scenario?.dossier) ? (draft.scenario.dossier as RoleplayDossier) : null,
    (draft.scenario?.objections ?? []) as ObjectionSeed[],
    // No debate a oferta e as regras enviadas são as do rascunho de debate, não estas.
    isDebate
      ? undefined
      : {
          offerName: draft.offers?.offer_name,
          offerUrl: draft.offers?.url,
          guardrails: (draft.scenario?.guardrails ?? []) as GuardrailSeed[],
        },
  );

  // Defaults globais (app_settings) — usados quando o draft não traz scenario.
  const { data: settings } = await db
    .from("app_settings")
    .select("default_difficulty, default_call_context_slug, default_methodology_slug")
    .eq("created_by", draft.created_by)
    .maybeSingle();

  /** Grava o registro no rascunho (e o que mais vier em `patch`). Nunca derruba o envio. */
  const saveProgress = async (patch: Record<string, unknown> = {}) => {
    const { error: saveErr } = await db
      .from("roleplay_drafts")
      .update({ error_detail: Object.keys(created).length > 0 ? { created } : null, ...patch })
      .eq("id", draftId);
    if (saveErr) console.error("export-roleplay: falha ao registrar o progresso do envio:", saveErr.message);
  };

  await saveProgress({ status: "exporting" });
  const { data: job } = await db
    .from("export_jobs")
    .insert({ draft_id: draftId, state: "running", started_at: new Date().toISOString(), created_by: draft.created_by })
    .select()
    .single();
  const jobId = job?.id;
  const setJob = (patch: Record<string, unknown>) =>
    jobId ? db.from("export_jobs").update(patch).eq("id", jobId) : Promise.resolve();

  // 1) login + impersonação no ambiente da conexão (hml | prod)
  const { env, token } = await authenticateConnection(connection);

  // Debate tem envio próprio (motor 3, tudo verbatim, sem fechamento): o caminho de
  // venda abaixo gravaria persona, prompt e conteúdo por etapa de comprador.
  if (isDebate) {
    const result = await exportDebateDraft(env, token, draft, (step) => setJob({ step }), {
      created,
      // O id do roleplay vai para a coluna assim que existe, não só no fim do envio.
      onCreated: () =>
        saveProgress(
          typeof created.case_setup_id === "number"
            ? { perfecting_case_setup_id: created.case_setup_id }
            : {},
        ),
    });
    // Tentativas anteriores que pararam no meio deixaram oferta/contexto/persona na
    // conta (debate não retoma): o aviso fica no item até alguém apagar o que sobrou.
    const leftovers = created.previous_attempts?.length ?? 0;
    if (leftovers > 0) {
      result.warnings.push(
        `${leftovers} tentativa(s) anterior(es) deste envio pararam no meio e deixaram registros na conta — os ids estão em "created.previous_attempts", no detalhe`,
      );
    }
    const detail = {
      persona_id: result.personaId,
      created: result.created,
      ...(result.warnings.length > 0 && { warnings: result.warnings }),
    };
    await db
      .from("roleplay_drafts")
      .update({
        status: "exported",
        perfecting_case_setup_id: result.caseSetupId,
        elevenlabs_agent_id: result.elevenlabsAgentId,
        error_detail: result.warnings.length > 0 ? detail : null,
      })
      .eq("id", draftId);
    // Sem a saída da IA: o diff da linha do tempo compara campos de venda e marcaria
    // tudo como editado. O manifesto (versão, diretrizes) continua registrado.
    await recordGenerations(db, { ...draft, generation_output: null }, [result.caseSetupId]);
    await setJob({ state: "done", finished_at: new Date().toISOString(), error_detail: detail });
    // A tela do debate mostra os avisos e se o tema entrou no catálogo do app de Debates.
    return { caseSetupId: result.caseSetupId, debateMeta: result.debateMeta, warnings: result.warnings };
  }

  // resolver call_context: scenario do draft → default global. Sem fallback: cair no
  // 1º da lista (Cold Call) mudava o tipo da ligação em silêncio — o comprador de uma
  // retomada atendia como se nunca tivesse ouvido falar do vendedor.
  // ⚠️ /role_plays/generate QUEBRA (500) se call_context OU dificuldade faltarem.
  const callContextSlug =
    draft.scenario?.call_context_slug ?? settings?.default_call_context_slug ?? null;
  const callContexts = await listCallContexts(env, token);
  const callContextTypeId = matchCallContextSlug(callContexts, callContextSlug)?.id;
  if (callContextTypeId == null) {
    throw new PerfectingError(422, {
      message: callContextSlug
        ? `tipo de chamada "${callContextSlug}" não existe em ${env}: escolha outro no rascunho`
        : "rascunho sem tipo de chamada: escolha um antes de enviar",
      available: callContexts.map((c) => c.slug),
    });
  }

  // dificuldade: scenario → default global → "medium"; sempre easy/medium/hard.
  const rawDifficulty = draft.scenario?.difficulty ?? settings?.default_difficulty ?? "medium";
  const difficulty = VALID_DIFFICULTIES.has(rawDifficulty) ? rawDifficulty : "medium";
  // O id explícito é o que garante que roleplay e objeções fiquem no mesmo nível:
  // o prompt só inclui objeção com difficulty_level_id IGUAL ao do case_setup.
  const difficultyLevelId = difficultyLevelIdFor(difficulty);

  // metodologia padrão (slug, resolvido no ambiente de destino). Sem ela o roleplay
  // nasce sem conteúdo por etapa — mas nunca derruba o envio: o fechamento tenta
  // vincular depois e o gate registra o que faltou.
  // O rascunho pode trazer a sua (tipo de ligação diferente pede metodologia diferente).
  const methodologySlug =
    draft.scenario?.methodology_slug ?? settings?.default_methodology_slug ?? null;
  let methodologyId: number | undefined;
  // Avisos do envio que não vêm do dossiê nem do status (taxonomia, regras, objeções).
  const sendWarnings: string[] = [];
  if (methodologySlug) {
    try {
      methodologyId = await resolveMethodologyId(env, token, methodologySlug);
      if (methodologyId == null) {
        console.warn(`export-roleplay[metodologia]: slug "${methodologySlug}" não existe em ${env}`);
        sendWarnings.push(
          `a metodologia "${methodologySlug}" não existe na conta de destino: o roleplay foi criado sem ela (sem conteúdo por etapa)`,
        );
      }
    } catch (e) {
      console.warn("export-roleplay[metodologia]: falha ao listar —", String(e));
      sendWarnings.push(`metodologia não vinculada na criação (falha ao listar: ${String(e)})`);
    }
  }

  // Payload escrito à mão em PROD vai verbatim: o contrato do `case_setup/create` é
  // conferido aqui, ANTES da primeira escrita — o FastAPI só recusaria (422) depois de
  // oferta e contexto criados. O `context_id` é fictício (o contexto pode não existir
  // ainda); o resto é o payload do envio. Envio que retoma um roleplay já criado não
  // passa pelo create e não é barrado.
  const verbatimDraft = draft.scenario?.case_setup_payload as Record<string, unknown> | null | undefined;
  const resuming = typeof created.case_setup_id === "number" || created.pending_case_setup != null;
  if (env === "prod" && verbatimDraft && !resuming) {
    const contractIssues = caseSetupCreateIssues(
      buildCaseSetupCreatePayload(
        env,
        { ...verbatimDraft, call_context_type_id: callContextTypeId, scenario_difficulty_level: difficulty },
        0,
        callContextTypeId,
        connection.default_user_group_id ?? null,
        {
          ...(methodologyId != null && { methodologyIds: [methodologyId] }),
          ...(difficultyLevelId != null && { difficultyLevelId }),
        },
      ),
    );
    if (contractIssues.length > 0) {
      throw new PerfectingError(422, {
        message:
          "O roleplay não seria aceito pela Perfecting como está: corrija o payload do rascunho e envie de novo (nada foi criado na conta)",
        issues: contractIssues,
      });
    }
  }

  // 2/3) OFFER + CONTEXT (reuso por conexão)
  const { perfectingOfferId, perfectingContextId } = await resolveOfferContext(
    db,
    draft,
    env,
    token,
    (step) => setJob({ step }),
  );
  // Persona e roleplay registrados numa tentativa anterior só valem neste contexto
  // (a ponte pode ter sido recriada: oferta/contexto apagados na Perfecting).
  if (created.context_id !== perfectingContextId) {
    delete created.persona_id;
    delete created.case_setup_id;
    delete created.pending_case_setup;
  }
  created.offer_id = perfectingOfferId;
  created.context_id = perfectingContextId;

  // Comprador da tentativa anterior (HML): gerar outro deixaria mais uma persona no
  // contexto, e roleplay sem persona travada sorteia entre todas a cada call.
  let reusedPersonaId: number | null = null;
  if (env === "hml" && previous && typeof created.persona_id === "number") {
    try {
      const persona = await getPersona(env, token, created.persona_id);
      if (persona.context_id == null || persona.context_id === perfectingContextId) {
        reusedPersonaId = created.persona_id;
      }
    } catch (e) {
      if (!(e instanceof PerfectingError && e.status === 404)) throw e;
    }
    if (reusedPersonaId == null) delete created.persona_id;
  }

  // 3) DOSSIÊ — quando o material descreve uma conta concreta: produtos e dores na
  // oferta e o comprador criado com as dores dele. Em HML o comprador nasce aqui
  // (antes das objeções, que passam a ser só dele); em PROD o comprador é criado depois
  // do case_setup (passo 5) e o dossiê é aplicado nele lá. As rotas de portfólio
  // existem nos dois ambientes (OpenAPI de PROD, 10/11/2026); `applyPortfolio` decide
  // pelo 404, não pelo ambiente.
  const dossier: RoleplayDossier | null = hasDossier(draft.scenario?.dossier)
    ? (draft.scenario.dossier as RoleplayDossier)
    : null;
  const dossierWarnings: string[] = [...buyerTextWarnings];
  let portfolio: PortfolioIds | null = null;
  let personaId: number | null = null;
  if (dossier) {
    dossierWarnings.push(...dossierLeakWarnings(dossier));
    await setJob({ step: "portfolio" });
    portfolio = await applyPortfolio(env, token, perfectingOfferId, dossier);
    dossierWarnings.push(...portfolio.warnings);
    if (env === "hml") {
      await setJob({ step: "persona" });
      if (reusedPersonaId != null) {
        personaId = reusedPersonaId;
        // O envio anterior pode ter parado entre criar a persona e aplicar o dossiê.
        dossierWarnings.push(...(await applyDossierToPersona(env, token, personaId, dossier, portfolio)));
      } else {
        const dossierPersona = await createDossierPersona(env, token, perfectingContextId, dossier, portfolio);
        personaId = dossierPersona.personaId;
        dossierWarnings.push(...dossierPersona.warnings);
      }
      created.persona_id = personaId;
      await saveProgress();
      await setJob({ error_detail: { persona_id: personaId } });
    }
  }

  // 3a) Objeções/guardrails do material — context-wide, herdados pelo case_setup.
  // Mesmo helper do modo playbook; nunca derruba o envio (falha vira aviso).
  const seedObjections = (draft.scenario?.objections ?? []) as ObjectionSeed[];
  const seedGuardrails = (draft.scenario?.guardrails ?? []) as GuardrailSeed[];
  if (seedObjections.length > 0 || seedGuardrails.length > 0) {
    await setJob({ step: "context_content" });
    // Os três níveis: o prompt é montado na hora da call com o nível escolhido pelo
    // vendedor naquela call, que pode diferir do nível do roleplay.
    const applied = await applyContextContent(
      env,
      token,
      perfectingContextId,
      seedObjections,
      seedGuardrails,
      DIFFICULTY_LEVEL_IDS,
      // Com dossiê, objeções só deste comprador: o backend ignora as sem persona
      // quando a persona tem as próprias, então as genéricas do contexto não vazam.
      personaId,
    );
    // Regra ou objeção do cliente que não entrou não pode ficar só no log: vai para
    // os avisos do envio (detalhe do item na Biblioteca).
    sendWarnings.push(...applied.warnings);
    if (applied.warnings.length > 0) {
      console.warn("export-roleplay[context_content]:", JSON.stringify(applied.warnings));
    }
  }

  // 3b) PERSONA HML — gerada do contexto, com voz v2 (HML aceita override de voz).
  // Em PROD a persona vem depois do case_setup (passo 5). Com dossiê já foi criada.
  // O perfil vai junto: o contexto é reescrito a partir da oferta e sozinho trocava
  // o comprador descrito (aluno → professora).
  if (env === "hml" && personaId == null) {
    await setJob({ step: "persona" });
    if (reusedPersonaId != null) {
      personaId = reusedPersonaId;
    } else {
      const persona = await generatePersonaFromContext(
        env,
        token,
        perfectingContextId,
        profilePersonaInstructions(draft.contexts?.target_notes),
      );
      personaId = persona.id;
    }
    created.persona_id = personaId;
    await saveProgress();
    await setJob({ error_detail: { persona_id: personaId } });
  }

  // 4) CASE SETUP
  // Se o draft traz um payload escrito à mão (scenario.case_setup_payload):
  //   prod → manda VERBATIM
  //   hml  → normaliza; se faltar profile/voz, completa via /generate e
  //          sobrepõe só training_* / instruções do verbatim.
  await setJob({ step: "case_setup" });
  const verbatim = draft.scenario?.case_setup_payload as
    | Record<string, unknown>
    | null
    | undefined;
  const scenarioInput = {
    call_context_type_id: callContextTypeId,
    scenario_difficulty_level: difficulty,
    training_objective: draft.scenario?.objective ?? undefined,
    training_targeted_sales_skills: draft.scenario?.skill ?? undefined,
    // /role_plays/generate quebra (500 genérico) com instruções longas demais.
    aditional_instructions: draft.scenario?.aditional_instructions
      ? truncateForApi(draft.scenario.aditional_instructions)
      : undefined,
  };
  // Roleplays que já existem no contexto: para retomar o da tentativa anterior e para
  // recusar nome repetido antes do POST (`_case_setup_uc` devolve 500 genérico).
  // Pela listagem da ORGANIZAÇÃO sem filtro de visibilidade: a do contexto esconde do
  // gestor os "Em desenvolvimento" criados por outro usuário, e um roleplay escondido
  // não seria retomado (duplicaria) nem barraria o nome.
  const listContextCaseSetups = async () =>
    toCaseSetupRefs(
      (await listOrganizationCaseSetups(env, token)).filter((c) => c.context_id === perfectingContextId),
    );
  const contextCaseSetups = await listContextCaseSetups();
  const adopted = adoptableCaseSetup(previous ? created : null, perfectingContextId, contextCaseSetups);

  let caseSetupId: number;
  let elevenlabs_agent_id: string | null;
  if (adopted) {
    // A tentativa anterior criou este roleplay e não terminou. Criar outro duplicaria.
    const raw = await getCaseSetupRaw(env, token, adopted.id);
    const agentId = typeof raw.elevenlabs_agent_id === "string" && raw.elevenlabs_agent_id
      ? raw.elevenlabs_agent_id
      : null;
    if (!agentId) {
      // O create da Perfecting grava o roleplay e só depois monta prompt e agente de
      // voz: sem agente, ele ficou pela metade (ou ainda está sendo montado). Não
      // reparamos sozinhos — o reparo recriaria o prompt por outro caminho.
      throw new PerfectingError(409, {
        message:
          `O roleplay ${adopted.id} ("${adopted.training_name}") foi criado na conta por um envio anterior, ` +
          "mas está sem agente de voz. Se aquele envio acabou de falhar por tempo, aguarde um minuto e envie de novo " +
          "(a Perfecting pode estar terminando de montá-lo). Se continuar assim, apague-o na Perfecting e envie de novo — " +
          "enquanto ele existir, o envio não cria outro",
      });
    }
    caseSetupId = adopted.id;
    elevenlabs_agent_id = agentId;
    sendWarnings.push(
      `roleplay ${adopted.id} reaproveitado de um envio anterior que não terminou (não foi criado outro)`,
    );
  } else {
    let genCase: Record<string, unknown>;
    if (verbatim) {
      const withIds = {
        ...verbatim,
        call_context_type_id: callContextTypeId,
        scenario_difficulty_level: difficulty,
      };
      if (env === "hml" && !isHmlCaseSetupComplete(withIds)) {
        const generated = await generateCaseSetup(env, token, perfectingContextId, scenarioInput);
        genCase = overlayVerbatimOnGenerated(generated, withIds);
      } else {
        genCase = withIds;
      }
    } else {
      genCase = await generateCaseSetup(env, token, perfectingContextId, scenarioInput);
    }

    const createOptions = {
      // omite generate_case_prompt → usa o default da API (true), igual aos exports
      // normais: a Perfecting monta o case prompt a partir dos nossos campos exatos.
      ...(methodologyId != null && { methodologyIds: [methodologyId] }),
      ...(difficultyLevelId != null && { difficultyLevelId }),
    };
    const userGroupId = connection.default_user_group_id ?? null;

    // Conferência do payload EXATO do create, antes do POST. O backend grava o
    // roleplay e só depois lê `buyer_agent_first_messages[0]` para criar o agente:
    // sem primeira fala ele nasce pela metade e a resposta é um 500 sem pista.
    const payload = buildCaseSetupCreatePayload(
      env,
      genCase,
      perfectingContextId,
      callContextTypeId,
      userGroupId,
      createOptions,
    );
    // Em PROD entra também o contrato do create (obrigatórios, tipos, enum): pega o
    // payload gerado pela Perfecting, que a conferência do início do envio não vê.
    const payloadIssues = [
      ...caseSetupPayloadIssues(payload),
      ...(env === "prod" ? caseSetupCreateIssues(payload) : []),
    ];
    if (payloadIssues.length > 0) {
      throw new PerfectingError(422, {
        message: verbatim
          ? "O roleplay não pode ser criado como está: corrija o payload do rascunho e envie de novo"
          : "A Perfecting gerou um roleplay incompleto: envie de novo (o conteúdo é gerado a cada envio)",
        issues: payloadIssues,
      });
    }
    const trainingName = String(payload.training_name);
    const clash = findCaseSetupByName(contextCaseSetups, trainingName);
    if (clash) {
      throw new PerfectingError(422, {
        message:
          `Já existe um roleplay chamado "${trainingName}" neste contexto da conta (roleplay ${clash.id}), ` +
          "e a Perfecting não aceita dois com o mesmo nome",
        issues: [
          verbatim
            ? `mude o nome do treino no rascunho, ou apague o roleplay ${clash.id} na Perfecting, e envie de novo`
            : `envie de novo (o nome é gerado a cada envio), ou apague o roleplay ${clash.id} na Perfecting`,
        ],
      });
    }

    // O nome enviado fica registrado ANTES do POST: se a resposta se perder (função
    // encerrada, timeout), é por ele que o reenvio acha o roleplay que já nasceu.
    created.pending_case_setup = { context_id: perfectingContextId, training_name: trainingName };
    await saveProgress();
    try {
      ({ id: caseSetupId, elevenlabs_agent_id } = await createCaseSetup(
        env,
        token,
        genCase,
        perfectingContextId,
        callContextTypeId,
        userGroupId,
        createOptions,
      ));
    } catch (e) {
      // O create pode ter gravado o roleplay antes de falhar. Sem conferir, o reenvio
      // criaria outro (nome gerado pela IA muda a cada tentativa).
      let half: { id: number } | undefined;
      let checked = false;
      try {
        half = findCaseSetupByName(await listContextCaseSetups(), trainingName);
        checked = true;
      } catch (lookupErr) {
        console.error("export-roleplay: não deu para conferir se o roleplay nasceu:", String(lookupErr));
      }
      if (half) {
        created.case_setup_id = half.id;
        delete created.pending_case_setup;
        const status = e instanceof PerfectingError ? e.status : 500;
        // Timeout, rede e gateway: a Perfecting pode ainda estar montando prompt e
        // agente. Erro de aplicação (500 e afins): parou de vez, o roleplay fica sem
        // agente e o reenvio o recusaria — melhor dizer já o que fazer.
        const maybeFinishing = [0, 408, 502, 503, 504].includes(status);
        throw new PerfectingError(status, {
          message: maybeFinishing
            ? `A Perfecting gravou o roleplay ${half.id} e a resposta não chegou (ela pode estar terminando de montar prompt e agente de voz). ` +
              "Aguarde um minuto e envie de novo: o envio continua nesse roleplay, sem criar outro"
            : `A Perfecting gravou o roleplay ${half.id} mas falhou ao montá-lo (prompt e agente de voz), e ele ficou pela metade. ` +
              `Apague o roleplay ${half.id} na Perfecting e envie de novo — enquanto ele existir, o envio não cria outro`,
          cause: e instanceof PerfectingError ? e.detail : String(e),
        });
      }
      // Conferido e não existe: nada a retomar. Sem conferir, o nome fica registrado.
      if (checked) delete created.pending_case_setup;
      throw e;
    }
  }
  // O id vai para o rascunho AGORA, não no fim: persona, status e fechamento ainda
  // podem falhar, e sem o id o reenvio não teria como saber que o roleplay existe.
  created.case_setup_id = caseSetupId;
  delete created.pending_case_setup;
  await saveProgress({ perfecting_case_setup_id: caseSetupId, elevenlabs_agent_id });

  // 4a) Status na conta — logo depois do create, que nasce sem status (visível para
  // todos) e não aceita o campo. Falha vira aviso: o roleplay já existe.
  const statusId = roleplayStatusIdFrom(draft.scenario);
  const statusWarnings =
    statusId != null
      ? (await applyRoleplayStatus(env, token, [caseSetupId], statusId)).warnings
      : [];
  if (statusWarnings.length > 0) console.warn("export-roleplay[status]:", statusWarnings[0]);

  // 4b) Comprador travado no roleplay (com ou sem dossiê): sem isso o backend sorteia
  // entre as personas do contexto a cada call, e o contexto é reusado pela conexão —
  // cada rascunho enviado nele deixa mais uma persona no sorteio.
  if (env === "hml" && personaId != null) {
    try {
      await setCaseSetupPersona(env, token, caseSetupId, personaId);
    } catch (e) {
      dossierWarnings.push(`persona não travada no roleplay: ${String(e)}`);
    }
  }

  // 5) PERSONA PROD
  let personaWarning: string | null = null;
  if (env === "prod") {
    await setJob({ step: "persona" });
    const attached = await attachProdPersona(env, token, perfectingContextId, caseSetupId, adopted != null);
    personaId = attached.personaId;
    personaWarning = attached.warning;
    if (personaWarning) console.warn("export-roleplay[persona]:", personaWarning);
    if (dossier && personaId != null) {
      const noPortfolio: PortfolioIds = {
        supported: false,
        productIds: new Map(),
        painIds: new Map(),
        warnings: [],
      };
      dossierWarnings.push(
        ...(await applyDossierToPersona(env, token, personaId, dossier, portfolio ?? noPortfolio)),
      );
    }
  }
  if (dossierWarnings.length > 0) {
    console.warn("export-roleplay[dossie]:", JSON.stringify(dossierWarnings));
  }

  const detail =
    personaId != null || personaWarning || dossierWarnings.length > 0 || statusWarnings.length > 0 ||
      sendWarnings.length > 0
      ? {
          ...(personaId != null && { persona_id: personaId }),
          ...(personaWarning && { persona_warning: personaWarning }),
          ...(dossierWarnings.length > 0 && { dossier_warnings: dossierWarnings }),
          ...(statusWarnings.length > 0 && { status_warning: statusWarnings[0] }),
          ...(sendWarnings.length > 0 && { send_warnings: sendWarnings }),
        }
      : null;
  // 6) FECHAMENTO — o create só monta a casca do roleplay: rubricas, conteúdo por
  // etapa e comportamento são outros endpoints, que levam minutos e não cabem nesta
  // invocação. Vai para "completing" e a complete-roleplay assume daqui; o gate de
  // lá é quem decide entre "exported" e "incomplete".
  // O disparo é aqui (e não no fim do lote) porque em PROD a persona só existe
  // depois do passo 5 — e sem persona nada do que o fechamento gera entra no prompt.
  const completionRun: CompletionRun = {
    case_setup_id: caseSetupId,
    context_id: perfectingContextId,
    persona_id: personaId,
    methodology_id: methodologyId ?? null,
    methodology_slug: methodologySlug,
    difficulty_level_id: difficultyLevelId ?? null,
    objections_seeded: seedObjections.length > 0,
    dossier,
    // Os do status também: é a lista que a Biblioteca mostra no detalhe do envio.
    ...((dossierWarnings.length > 0 || statusWarnings.length > 0 || sendWarnings.length > 0) && {
      warnings: [...statusWarnings, ...sendWarnings, ...dossierWarnings],
    }),
    stage: "queued",
    steps: {},
    attempt_round: 1,
    started_at: new Date().toISOString(),
    finished_at: null,
  };
  await db
    .from("roleplay_drafts")
    .update({
      status: "completing",
      perfecting_case_setup_id: caseSetupId,
      elevenlabs_agent_id,
      error_detail:
        personaWarning || dossierWarnings.length > 0 || statusWarnings.length > 0 || sendWarnings.length > 0
          ? detail
          : null,
      completion_run: completionRun,
    })
    .eq("id", draftId);
  await recordGenerations(db, draft, [caseSetupId]);
  await setJob({
    state: "done",
    finished_at: new Date().toISOString(),
    error_detail: detail,
  });
  invokeFunction("complete-roleplay", { draftId });

  return { caseSetupId };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const denied = await requireUser(req);
  if (denied) return denied;

  let draftIds: string[] = [];
  let stage = "";
  try {
    const body = await req.json();
    if (Array.isArray(body.draftIds)) draftIds = body.draftIds;
    else if (body.draftId) draftIds = [body.draftId];
    stage = typeof body.stage === "string" ? body.stage : "";
  } catch {
    return json({ ok: false, error: "corpo inválido" }, 400);
  }
  if (draftIds.length === 0) return json({ ok: false, error: "nenhum draftId" }, 400);

  // Consulta de envios em andamento: só destrava o que venceu (função encerrada no
  // meio, sem gravar sucesso nem erro). A Biblioteca chama enquanto há rascunho de
  // roleplay em "exporting"; nunca dispara um envio.
  if (stage === "poll") {
    const released: string[] = [];
    for (const id of draftIds) {
      const { data: cur } = await db
        .from("roleplay_drafts")
        .select("status, updated_at, scenario, error_detail")
        .eq("id", id)
        .maybeSingle();
      // "exporting" de rascunho de playbook é do implement-playbook (até 90 min).
      if (!cur || cur.status !== "exporting" || cur.scenario?.generation_mode === "playbook") continue;
      if (!isStaleSend(cur.updated_at, Date.now(), ROLEPLAY_SEND_STALE_MS)) continue;
      // Mantém o registro do que já foi criado: é ele que evita duplicar no reenvio.
      const kept = previousCreated(cur, true) ?? {};
      const detail = withCreated(staleSendError(), kept);
      const { error: releaseErr } = await db
        .from("roleplay_drafts")
        .update({ status: "error", error_detail: detail })
        .eq("id", id)
        .eq("status", "exporting");
      if (releaseErr) {
        console.error("export-roleplay: falha ao destravar envio vencido:", releaseErr.message);
        continue;
      }
      await db
        .from("export_jobs")
        .update({ state: "error", error_detail: detail, finished_at: new Date().toISOString() })
        .eq("draft_id", id)
        .eq("state", "running");
      released.push(id);
    }
    return json({ ok: true, released });
  }

  // Lote: sequencial (cada export = ~3 gerações de IA → limitar concorrência).
  const results: Array<{ draftId: string; ok: boolean; caseSetupId?: number; error?: unknown }> = [];
  for (const id of draftIds) {
    // Envio vivo deste rascunho: entrar junto criaria um segundo roleplay. A recusa
    // fica FORA do try — o catch marcaria erro num envio que ainda está rodando.
    const { data: cur } = await db
      .from("roleplay_drafts")
      .select("status, updated_at, scenario")
      .eq("id", id)
      .maybeSingle();
    if (
      cur?.status === "exporting" &&
      (cur.scenario?.generation_mode === "playbook" ||
        !isStaleSend(cur.updated_at, Date.now(), ROLEPLAY_SEND_STALE_MS))
    ) {
      results.push({ draftId: id, ok: false, error: { status: 409, detail: SEND_IN_PROGRESS_MESSAGE } });
      continue;
    }

    const progress: { created: SendCreated } = { created: {} };
    try {
      const { caseSetupId, debateMeta, warnings } = await exportDraft(id, progress);
      results.push({
        draftId: id,
        ok: true,
        caseSetupId,
        ...(debateMeta ? { debateMeta } : {}),
        ...(warnings && warnings.length > 0 ? { warnings } : {}),
      });
    } catch (e) {
      // Com o que já foi criado na conta: o reenvio retoma por aqui, e quem precisar
      // desfazer à mão sabe quais ids apagar.
      const detail = withCreated(
        e instanceof PerfectingError ? { status: e.status, detail: e.detail } : { message: String(e) },
        progress.created,
      );
      await db.from("roleplay_drafts").update({ status: "error", error_detail: detail }).eq("id", id);
      await db
        .from("export_jobs")
        .update({ state: "error", error_detail: detail, finished_at: new Date().toISOString() })
        .eq("draft_id", id)
        .eq("state", "running");
      results.push({ draftId: id, ok: false, error: detail });
    }
  }

  const allOk = results.every((r) => r.ok);
  return json({ ok: allOk, results }, allOk ? 200 : 207);
});
