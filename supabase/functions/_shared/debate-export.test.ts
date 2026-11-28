import { beforeEach, describe, expect, it, vi } from "vitest";

// Toda função de rede que o `debate-export.ts` importa vira `vi.fn()` explícito: nada do
// cliente real é espalhado aqui, para um import esquecido falhar em vez de ir à rede.
// Só o que é puro (erro, níveis e status) continua o de verdade.
vi.mock("./perfecting.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./perfecting.ts")>();
  return {
    PerfectingError: actual.PerfectingError,
    DIFFICULTY_LEVEL_IDS: actual.DIFFICULTY_LEVEL_IDS,
    difficultyLevelIdFor: actual.difficultyLevelIdFor,
    roleplayStatusIdFrom: actual.roleplayStatusIdFrom,
    applyRoleplayStatus: vi.fn(),
    createCaseSetupRaw: vi.fn(),
    createOnce: vi.fn(),
    getCaseSetupRaw: vi.fn(),
    listAvatarVoiceLinks: vi.fn(),
    listCaseSetupMethodologies: vi.fn(),
    listCallContexts: vi.fn(),
    listMethodologySteps: vi.fn(),
    listObjectionTypes: vi.fn(),
    listOffers: vi.fn(),
    listPersonaAvatars: vi.fn(),
    listPersonaVoicesV2: vi.fn(),
    listStepKnowledgeLinks: vi.fn(),
    listVoicesV1: vi.fn(),
    patchCaseSetup: vi.fn(),
    patchStepKnowledge: vi.fn(),
    putDebateMeta: vi.fn(),
    putCaseSetupFeedbackConfig: vi.fn(),
    putCaseSetupFields: vi.fn(),
    resolveMethodologyId: vi.fn(),
    runCaseSetupRepairStep: vi.fn(),
    setCaseSetupMethodologies: vi.fn(),
  };
});

import * as perfecting from "./perfecting.ts";
import { PerfectingError } from "./perfecting.ts";
import { type DebateDraft, emptyDebateDraft } from "./debate.ts";
import { exportDebateDraft } from "./debate-export.ts";
import type { SendCreated } from "./send-progress.ts";

const api = vi.mocked(perfecting);

const METHODOLOGY_ID = 5159;
const OFFER_ID = 501;
const CONTEXT_ID = 502;
const PERSONA_ID = 503;
const CASE_SETUP_ID = 504;

const STEPS = [
  { id: 1304, name: "Oposição", order: 3 },
  { id: 1302, name: "Prova do livro", order: 1 },
  { id: 1303, name: "Raciocínio", order: 2 },
];

const ANCHORS = {
  obra: "Filhos do Sol e o prisma de diamante, de Theo Orosco",
  tema: "Terceirização da culpa",
  mocao: "Quem culpa os outros pelos próprios fracassos não consegue melhorar.",
  lado_aluno: "contra" as const,
  oponente_nome: "Manuela Rocha",
  oponente_idade: 14,
  oponente_genero: "feminino" as const,
};

// O mesmo rascunho completo do `debate.test.ts` (copiado: importar de lá rodaria a suíte de novo).
function fullDraft(): DebateDraft {
  const d = emptyDebateDraft(ANCHORS, STEPS);
  return {
    ...d,
    titulo: "Terceirização da culpa · contesta",
    oponente_descricao: "uma aluna de 14 anos do 9º ano",
    oponente_papel: "Debatedora que sustenta a moção",
    oponente_personalidade: "Você mora com os pais.",
    conhecimento_previo: "É um treino voluntário de debate.",
    instrucao_aluno: "Você contesta a moção.",
    briefing: [{ titulo: "Moção", texto: ANCHORS.mocao }],
    etapas: d.etapas.map((e) => ({
      ...e,
      regras: [{ titulo: "Regra", texto: `regra ${e.ordem}` }],
      foco_aluno: `foco ${e.ordem}`,
      primeiras_falas: [`Oi, etapa ${e.ordem}. Posso começar?`],
    })),
    objecoes: [{ titulo: "Sem exemplo", fala_exemplo: "Me dá um exemplo?", detalhes: "afirma sem exemplo", ceder_se: "conta um momento fiel" }],
    guardrails: [{ nome: "Oponente, não juíza", instrucao: "Nunca avalie o colega." }],
  };
}

const META = { book_slug: "filhos-do-sol", theme_key: "t25", bncc_codes: ["EF89LP12", " EF69LP44 ", ""] };

function makeDraft(over: { debate?: Partial<DebateDraft>; debate_meta?: unknown; scenario?: Record<string, unknown> } = {}) {
  return {
    id: "a1b2c3d4-0000-0000-0000-000000000000",
    connections: { default_user_group_id: null },
    scenario: {
      generation_mode: "debate",
      methodology_slug: "debate-literario",
      difficulty: "medium",
      role_play_status_id: 2,
      debate: { ...fullDraft(), ...over.debate },
      ...("debate_meta" in over ? { debate_meta: over.debate_meta } : {}),
      ...over.scenario,
    },
  };
}

/** Escritas na conta, na ordem em que aconteceram. */
let writes: string[];
/** Passos anunciados a quem chama (`export_jobs.step`). */
let stepsSeen: string[];
const setStep = (s: string) => {
  stepsSeen.push(s);
};

const run = (draft: unknown, hooks?: Parameters<typeof exportDebateDraft>[4]) =>
  exportDebateDraft("hml", "token", draft, setStep, hooks);

const HAPPY_WRITES = [
  "POST /offer/create",
  "POST /context/create",
  "POST /persona/create",
  "case_setup/create",
  "status 1",
  `POST /case_setup_${CASE_SETUP_ID}/step_knowledge`,
  `POST /case_setup_${CASE_SETUP_ID}/step_knowledge`,
  `POST /case_setup_${CASE_SETUP_ID}/step_knowledge`,
  `POST /case_setup_${CASE_SETUP_ID}/objections`,
  `POST /case_setup_${CASE_SETUP_ID}/objections`,
  `POST /case_setup_${CASE_SETUP_ID}/objections`,
  `POST /context_${CONTEXT_ID}/guardrails`,
  "feedback_config",
  "fields",
  "patch status 2",
  "repair update_prompt",
  "repair elevenlabs_agent",
];
const withMethodologyFix = () => {
  const out = [...HAPPY_WRITES];
  out.splice(out.indexOf("status 1") + 1, 0, "set_methodologies");
  return out;
};

beforeEach(() => {
  vi.resetAllMocks();
  writes = [];
  stepsSeen = [];
  const stepKnowledge: Array<{ id: number; title: string; methodology_step_ids: number[] }> = [];

  api.resolveMethodologyId.mockResolvedValue(METHODOLOGY_ID);
  api.listMethodologySteps.mockResolvedValue(STEPS);
  api.listCallContexts.mockResolvedValue([{ id: 11, slug: "qualificacao_inicial_discovery_call" }] as never);
  api.listObjectionTypes.mockResolvedValue([{ id: 2, slug: "confianca-credibilidade" }] as never);
  api.listVoicesV1.mockResolvedValue([{ id: 1, gender_id: 2, voice_model_id: "abc" }]);
  api.listOffers.mockResolvedValue([]);
  api.listPersonaAvatars.mockResolvedValue([{ id: 19, gender_id: 2, age_group_id: 1, is_active: true }]);
  api.listPersonaVoicesV2.mockResolvedValue([{ id: 17, gender_id: 2, age_group_id: 1 }]);
  api.listAvatarVoiceLinks.mockResolvedValue([{ persona_avatar_id: 19, persona_voice_v2_id: 17 }]);

  api.createOnce.mockImplementation((async (_env: unknown, _token: unknown, path: string, body: Record<string, unknown>) => {
    writes.push(`POST ${path}`);
    if (path === "/offer/create") return { id: OFFER_ID };
    if (path === "/context/create") return { id: CONTEXT_ID };
    if (path === "/persona/create") return { id: PERSONA_ID };
    if (path.endsWith("/step_knowledge")) {
      const row = {
        id: 900 + stepKnowledge.length,
        title: String(body.title),
        methodology_step_ids: body.methodology_step_ids as number[],
      };
      stepKnowledge.push(row);
      return { id: row.id };
    }
    return { id: 1 };
  }) as never);
  api.createCaseSetupRaw.mockImplementation(async () => {
    writes.push("case_setup/create");
    return CASE_SETUP_ID;
  });
  api.applyRoleplayStatus.mockImplementation(async (_e, _t, ids, statusId) => {
    writes.push(`status ${statusId}`);
    return { applied: ids, warnings: [] };
  });
  api.listCaseSetupMethodologies.mockResolvedValue([{ id: METHODOLOGY_ID, name: "Debate literário" }]);
  api.setCaseSetupMethodologies.mockImplementation(async () => {
    writes.push("set_methodologies");
  });
  api.listStepKnowledgeLinks.mockImplementation(async () => stepKnowledge.map((r) => ({ ...r })));
  api.patchStepKnowledge.mockImplementation((async () => {
    writes.push("patch step_knowledge");
  }) as never);
  api.putCaseSetupFeedbackConfig.mockImplementation(async () => {
    writes.push("feedback_config");
  });
  api.putCaseSetupFields.mockImplementation(async () => {
    writes.push("fields");
  });
  api.patchCaseSetup.mockImplementation(async (_e, _t, _id, patch) => {
    writes.push(`patch status ${patch.role_play_status_id}`);
  });
  api.runCaseSetupRepairStep.mockImplementation((async (_e: unknown, _t: unknown, _id: unknown, step: string) => {
    writes.push(`repair ${step}`);
  }) as never);
  api.getCaseSetupRaw.mockResolvedValue({ elevenlabs_agent_id: "agent_abc" } as never);
  api.putDebateMeta.mockImplementation(async () => {
    writes.push("debate_meta");
    return {};
  });
});

describe("envio de debate com tema do catálogo", () => {
  it("grava tudo na ordem e cadastra o tema por último, despublicado", async () => {
    const created: SendCreated = {};
    const result = await run(makeDraft({ debate_meta: META }), { created });

    expect(writes).toEqual([...HAPPY_WRITES, "debate_meta"]);
    expect(stepsSeen).toEqual([
      "offer", "context", "persona", "case_setup", "step_knowledge", "objections", "guardrails", "feedback", "agent", "debate_meta",
    ]);
    expect(api.putDebateMeta).toHaveBeenCalledTimes(1);
    expect(api.putDebateMeta).toHaveBeenCalledWith("hml", "token", CASE_SETUP_ID, {
      book_slug: "filhos-do-sol",
      theme_key: "t25",
      motion: ANCHORS.mocao,
      student_side: "ataque",
      bncc_codes: ["EF89LP12", "EF69LP44"],
      published: false,
    });
    expect(result).toMatchObject({
      caseSetupId: CASE_SETUP_ID,
      personaId: PERSONA_ID,
      elevenlabsAgentId: "agent_abc",
      debateMeta: "registered",
    });
    // Nenhum bloco que engole erro engoliu um: mock mal formado apareceria aqui.
    expect(result.warnings).toEqual([]);
  });

  it("os corpos levam os ids criados nos passos anteriores", async () => {
    await run(makeDraft({ debate_meta: META }));

    const posts = api.createOnce.mock.calls.map((c) => [c[2], c[3]] as [string, Record<string, unknown>]);
    expect(posts.find(([p]) => p === "/context/create")![1]).toMatchObject({ offer_id: OFFER_ID });
    expect(posts.find(([p]) => p === "/persona/create")![1]).toMatchObject({
      context_id: CONTEXT_ID, name: "Manuela Rocha", voice_id: 17, persona_avatar_id: 19,
    });
    expect(api.createCaseSetupRaw).toHaveBeenCalledWith(
      "hml", "token", expect.objectContaining({ context_id: CONTEXT_ID, methodology_ids: [METHODOLOGY_ID] }), false,
    );
    const knowledge = posts.filter(([p]) => p.endsWith("/step_knowledge")).map(([, b]) => b);
    expect(knowledge.map((b) => b.methodology_step_ids)).toEqual([[1302], [1303], [1304]]);
    expect(knowledge.every((b) => b.persona_id === PERSONA_ID)).toBe(true);
    const objections = posts.filter(([p]) => p.endsWith("/objections")).map(([, b]) => b);
    expect(objections.map((b) => b.difficulty_level_id)).toEqual([1, 2, 3]);
    expect(objections.every((b) => b.objection_type_id === 2)).toBe(true);
    expect(api.putCaseSetupFields).toHaveBeenCalledWith("hml", "token", CASE_SETUP_ID, {
      prompt_builder_engine_id: 3,
      persona_id: PERSONA_ID,
    });
    expect(api.patchStepKnowledge).not.toHaveBeenCalled();
  });

  it('aluno "a_favor" vira "defesa" no cadastro', async () => {
    const result = await run(makeDraft({ debate: { lado_aluno: "a_favor" }, debate_meta: META }));
    expect(api.putDebateMeta.mock.calls[0][3]).toMatchObject({ student_side: "defesa", published: false });
    expect(result.debateMeta).toBe("registered");
  });

  it("registra o cadastro em `created` (o mesmo objeto de quem chama) e avisa a cada id", async () => {
    const created: SendCreated = { previous_attempts: [{ offer_id: 1 }] };
    const onCreated = vi.fn();
    const result = await run(makeDraft({ debate_meta: META }), { created, onCreated });

    expect(result.created).toBe(created);
    expect(created).toEqual({
      previous_attempts: [{ offer_id: 1 }],
      offer_id: OFFER_ID,
      context_id: CONTEXT_ID,
      persona_id: PERSONA_ID,
      voice: { voiceId: 17, avatarId: 19 },
      case_setup_id: CASE_SETUP_ID,
      debate_meta: { book_slug: "filhos-do-sol", theme_key: "t25" },
    });
    // oferta, contexto, persona, roleplay e cadastro.
    expect(onCreated).toHaveBeenCalledTimes(5);
  });

  it("`onCreated` que lança não derruba o envio", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onCreated = vi.fn().mockRejectedValue(new Error("banco fora"));
    const result = await run(makeDraft({ debate_meta: META }), { onCreated });
    spy.mockRestore();

    expect(result.debateMeta).toBe("registered");
    expect(writes).toEqual([...HAPPY_WRITES, "debate_meta"]);
  });

  it("envio que cai no meio deixa em `created` o que já existia na conta", async () => {
    const created: SendCreated = {};
    api.createCaseSetupRaw.mockRejectedValue(new PerfectingError(500, "Internal Server Error"));

    await expect(run(makeDraft({ debate_meta: META }), { created })).rejects.toMatchObject({ status: 500 });
    expect(created).toEqual({
      offer_id: OFFER_ID,
      context_id: CONTEXT_ID,
      persona_id: PERSONA_ID,
      voice: { voiceId: 17, avatarId: 19 },
    });
    expect(api.putDebateMeta).not.toHaveBeenCalled();
  });
});

describe("envio de debate sem tema do catálogo", () => {
  it("sem `debate_meta` o cadastro nem é tentado", async () => {
    const created: SendCreated = {};
    const result = await run(makeDraft(), { created });

    expect(api.putDebateMeta).not.toHaveBeenCalled();
    expect(result.debateMeta).toBe("none");
    expect(writes).toEqual(HAPPY_WRITES);
    expect(stepsSeen).not.toContain("debate_meta");
    expect(created).not.toHaveProperty("debate_meta");
    expect(result.warnings).toEqual([]);
  });

  it("`debate_meta` nulo (o que a tela grava no debate avulso) também é 'none'", async () => {
    const result = await run(makeDraft({ debate_meta: null }));
    expect(api.putDebateMeta).not.toHaveBeenCalled();
    expect(result.debateMeta).toBe("none");
  });

  // Achado, não regra: referência pela metade é lida como "sem tema" (`parseDebateMetaRef`
  // devolve null), e o roleplay é criado fora do catálogo sem aviso. A tela só grava os
  // dois campos juntos ou null; se outro caminho gravar pela metade, é aqui que some.
  it.each([
    ["livro sem tema", { book_slug: "filhos-do-sol", theme_key: " " }],
    ["tema sem livro", { theme_key: "t25" }],
  ])("%s: envia como debate avulso, sem aviso", async (_name, debate_meta) => {
    const result = await run(makeDraft({ debate_meta }));
    expect(api.putDebateMeta).not.toHaveBeenCalled();
    expect(result.debateMeta).toBe("none");
    expect(result.warnings).toEqual([]);
  });
});

describe("tema do catálogo inválido", () => {
  const networkFns = () =>
    Object.entries(api).filter(([, fn]) => vi.isMockFunction(fn)) as Array<[string, ReturnType<typeof vi.fn>]>;

  it.each([
    ["tema com espaço", { ...META, theme_key: "t 25" }, "tema com identificador inválido"],
    ["livro com maiúscula", { ...META, book_slug: "Filhos-do-Sol" }, "livro com identificador inválido"],
    ["código da BNCC longo demais", { ...META, bncc_codes: ["x".repeat(121)] }, "código da BNCC vazio ou longo demais"],
  ])("%s: 422 antes de qualquer chamada à conta", async (_name, debate_meta, issue) => {
    const created: SendCreated = {};
    const err = await run(makeDraft({ debate_meta }), { created }).catch((e) => e);

    expect(err).toBeInstanceOf(PerfectingError);
    expect(err.status).toBe(422);
    expect(err.detail.issues).toContain(issue);
    expect(networkFns().length).toBeGreaterThan(20);
    for (const [name, fn] of networkFns()) expect(fn, name).not.toHaveBeenCalled();
    expect(stepsSeen).toEqual([]);
    expect(created).toEqual({});
  });

  // O lado decide em que metade do tema o roleplay entra no app de Debates. Sem esta
  // trava, qualquer valor fora de "contra" era cadastrado como "defesa".
  it.each([[undefined], [""], ["ataque"], ["Contra"]])(
    "lado do aluno %j: 422 antes de criar, em vez de cadastrar como defesa",
    async (lado) => {
      const err = await run(makeDraft({ debate: { lado_aluno: lado as never }, debate_meta: META })).catch((e) => e);

      expect(err).toBeInstanceOf(PerfectingError);
      expect(err.status).toBe(422);
      expect(err.detail.issues).toContain("lado do aluno inválido");
      for (const [name, fn] of networkFns()) expect(fn, name).not.toHaveBeenCalled();
    },
  );

  it("moção acima de 600 caracteres também barra o cadastro antes de criar", async () => {
    const mocao = `${"Quem culpa os outros não melhora. ".repeat(18)}`;
    expect(mocao.trim().length).toBeGreaterThan(600);
    const err = await run(makeDraft({ debate: { mocao }, debate_meta: META })).catch((e) => e);

    expect(err).toBeInstanceOf(PerfectingError);
    expect(err.status).toBe(422);
    expect(api.createOnce).not.toHaveBeenCalled();
    expect(api.createCaseSetupRaw).not.toHaveBeenCalled();
  });
});

describe("cadastro do tema que falha no fim", () => {
  it.each([
    ["recusa da Perfecting", () => new PerfectingError(409, { detail: "já existe debate publicado" }), "já existe debate publicado"],
    ["erro de rede", () => new Error("fetch failed"), "fetch failed"],
  ])("%s: o envio termina, com aviso e o id do roleplay", async (_name, makeError, fragment) => {
    const created: SendCreated = {};
    api.putDebateMeta.mockRejectedValue(makeError());
    const result = await run(makeDraft({ debate_meta: META }), { created });

    expect(result.caseSetupId).toBe(CASE_SETUP_ID);
    expect(result.elevenlabsAgentId).toBe("agent_abc");
    expect(result.debateMeta).toBe("failed");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('"t25"');
    expect(result.warnings[0]).toContain(fragment);
    expect(created).not.toHaveProperty("debate_meta");
    expect(created.case_setup_id).toBe(CASE_SETUP_ID);
    expect(writes).toEqual(HAPPY_WRITES);
    expect(stepsSeen.at(-1)).toBe("debate_meta");
  });
});

describe("metodologia do roleplay conferida depois do create", () => {
  it("vínculo exato: não refaz", async () => {
    const result = await run(makeDraft({ debate_meta: META }));
    expect(api.listCaseSetupMethodologies).toHaveBeenCalledWith("hml", "token", CASE_SETUP_ID);
    expect(api.setCaseSetupMethodologies).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([]);
  });

  it.each([
    ["nenhuma vinculada", []],
    ["outra no lugar", [{ id: 7, name: "SPIN" }]],
    ["a certa e mais uma", [{ id: METHODOLOGY_ID, name: "Debate" }, { id: 7, name: "SPIN" }]],
  ])("%s: refaz o vínculo só com a escolhida", async (_name, linked) => {
    api.listCaseSetupMethodologies.mockResolvedValue(linked);
    const result = await run(makeDraft({ debate_meta: META }));

    expect(api.setCaseSetupMethodologies).toHaveBeenCalledTimes(1);
    expect(api.setCaseSetupMethodologies).toHaveBeenCalledWith("hml", "token", CASE_SETUP_ID, [METHODOLOGY_ID]);
    expect(writes).toEqual([...withMethodologyFix(), "debate_meta"]);
    expect(result.warnings).toEqual([]);
    expect(result.debateMeta).toBe("registered");
  });

  it("a conferência falha: vira aviso e o envio segue até o cadastro", async () => {
    api.listCaseSetupMethodologies.mockRejectedValue(new PerfectingError(500, "boom"));
    const result = await run(makeDraft({ debate_meta: META }));

    expect(api.setCaseSetupMethodologies).not.toHaveBeenCalled();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("não deu para conferir a metodologia");
    expect(result.warnings[0]).toContain("boom");
    expect(writes).toEqual([...HAPPY_WRITES, "debate_meta"]);
    expect(result.debateMeta).toBe("registered");
  });

  it("refazer o vínculo falha: vira aviso e o envio segue", async () => {
    api.listCaseSetupMethodologies.mockResolvedValue([]);
    api.setCaseSetupMethodologies.mockRejectedValue(new PerfectingError(422, { detail: "recusado" }));
    const result = await run(makeDraft({ debate_meta: META }));

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("recusado");
    expect(writes).toEqual([...HAPPY_WRITES, "debate_meta"]);
    expect(result.caseSetupId).toBe(CASE_SETUP_ID);
  });
});

describe("portões antes da primeira escrita", () => {
  it("metodologia que não existe na conta: 422 sem criar nada", async () => {
    api.resolveMethodologyId.mockResolvedValue(undefined);
    await expect(run(makeDraft({ debate_meta: META }))).rejects.toMatchObject({ status: 422 });
    expect(writes).toEqual([]);
  });

  it("rascunho com pendência: 422 com a lista, sem consultar a conta", async () => {
    const err = await run(makeDraft({ debate: { oponente_personalidade: " " }, debate_meta: META })).catch((e) => e);
    expect(err.status).toBe(422);
    expect(err.detail.issues).toContain("falta personalidade da oponente");
    expect(api.resolveMethodologyId).not.toHaveBeenCalled();
  });
});
