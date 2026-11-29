"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Checkbox, Input, Select, SelectItem, Textarea, addToast } from "@heroui/react";
import { ArrowUpTrayIcon, SparklesIcon } from "@heroicons/react/24/outline";
import { Card } from "@/app/components/ui/card";
import { Button } from "@/app/components/ui/button";
import { PageHeader } from "@/app/components/ui/page-header";
import { ConfirmDialog, type ConfirmConfig } from "@/app/components/ui/confirm-dialog";
import { SendStatusModal, type SendStatus } from "@/app/components/ui/send-status-modal";
import { SectionTitle, TopicList } from "@/app/components/creation/dossier-editor";
import { ObjectionListEditor } from "@/app/components/content/objection-list-editor";
import { GuardrailListEditor } from "@/app/components/content/guardrail-list-editor";
import { ConnectionPicker } from "@/app/components/ui/connection-picker";
import { CalibrationBoard } from "@/app/components/debate/calibration-board";
import { DestinationSummary } from "@/app/components/ui/destination-summary";
import { managerSelectClassNames } from "@/app/lib/select-classnames";
import { useConnections } from "@/app/lib/use-connections";
import { useUnsavedGuard } from "@/app/lib/use-unsaved-guard";
import { isProduction } from "@/app/lib/connection-label";
import {
  createDraftFromText,
  invokeExport,
  listDestinationMethodologies,
  processDebateImport,
  registerDebateMeta,
  uploadAndExtract,
} from "@/app/lib/db";
import type { GeneratorManifest, Methodology } from "@/app/lib/types";
import { ROLE_PLAY_STATUSES } from "@/supabase/functions/_shared/roleplay-adjust-model";
import {
  DEBATE_FEEDBACK_MODULES,
  type DebateAnchors,
  type DebateDraft,
  debateBuyerTexts,
  debateDraftIssues,
  emptyDebateDraft,
  mergeDebateAiResult,
  type MethodologyStepRef,
  sortSteps,
} from "@/supabase/functions/_shared/debate";
import { describeBuyerTextIssue, findReservedTerms } from "@/supabase/functions/_shared/buyer-text-lint";
import {
  DEBATE_BOOKS,
  type DebateBook,
  type DebateTheme,
  findDebateBook,
  findDebateTheme,
  ladoAlunoFor,
  type StudentSide,
  studentSideFor,
  studentSideLabel,
} from "@/supabase/functions/_shared/debate-catalog";

const DIFFICULTIES = [
  { key: "easy", label: "Fácil" },
  { key: "medium", label: "Médio" },
  { key: "hard", label: "Difícil" },
];
const NO_STATUS = "__none__";
const field = { inputWrapper: "bg-white" };

const EMPTY_ANCHORS: DebateAnchors = {
  obra: "",
  tema: "",
  mocao: "",
  lado_aluno: "contra",
  // A oponente dos temas que já estão no ar. Troque se o material trouxer outra.
  oponente_nome: "Manuela Rocha",
  oponente_idade: 14,
  oponente_genero: "feminino",
};

const LAST_CONNECTION_KEY = "facility:debate:last-connection";
const lines = (v: string) => v.split("\n").map((s) => s.trim()).filter(Boolean);
const codes = (v: string) => v.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);

/**
 * Debate: o aluno debate com uma oponente de IA a partir de uma obra. Vai para a
 * Perfecting no motor de debate, com persona, conteúdo por etapa, contra-argumentos e
 * regras gravados como estão aqui (ver `_shared/debate.ts`). O "+ Criar roleplay" da
 * Perfecting grava debate como venda — por isso este caminho existe.
 */
export default function DebatePage() {
  const { connections, error: connectionsError, reload: reloadConnections } = useConnections();
  const [connectionId, setConnectionId] = useState("");
  const [methodologies, setMethodologies] = useState<Methodology[]>([]);
  const [methodologyId, setMethodologyId] = useState("");
  const [steps, setSteps] = useState<MethodologyStepRef[]>([]);
  const [loadingDest, setLoadingDest] = useState(false);
  const [difficulty, setDifficulty] = useState("medium");
  const [status, setStatus] = useState("1");
  const [anchors, setAnchors] = useState<DebateAnchors>(EMPTY_ANCHORS);
  const [text, setText] = useState("");
  const [fileNames, setFileNames] = useState<string[]>([]);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [draftState, setDraft] = useState<DebateDraft | null>(null);
  const draft = draftState;
  const [generator, setGenerator] = useState<GeneratorManifest | null>(null);
  const [confirm, setConfirm] = useState<ConfirmConfig | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendStatus, setSendStatus] = useState<SendStatus>("sending");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sentCaseSetup, setSentCaseSetup] = useState<number | null>(null);
  /** Assinatura do debate que já foi enviado: editar depois volta a contar como não salvo. */
  const [sentSig, setSentSig] = useState<string | null>(null);
  /** Tema do catálogo que está sendo calibrado; null = debate avulso (fora do app de Debates). */
  const [themeRef, setThemeRef] = useState<{ book_slug: string; theme_key: string } | null>(null);
  /**
   * Livro escolhido. Começa vazio de propósito, mesmo com um só no catálogo, e não é
   * lembrado entre visitas: quem cria o debate escolhe o livro toda vez.
   */
  const [bookSlug, setBookSlug] = useState("");
  const [bncc, setBncc] = useState("");
  const [boardReload, setBoardReload] = useState(0);
  /** Como o tema ficou no catálogo do app de Debates no último envio, e os avisos dele. */
  const [sentMeta, setSentMeta] = useState<"registered" | "failed" | "none" | null>(null);
  const [sentWarnings, setSentWarnings] = useState<string[]>([]);
  const debateCard = useRef<HTMLDivElement>(null);
  /** "Gerar e enviar" em andamento: processa com IA e, sem pendência, já cria na conta. */
  const [autoRunning, setAutoRunning] = useState(false);
  /** Abre o que foi gerado para leitura e edição (sempre aberto quando há pendência). */
  const [reviewOpen, setReviewOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /** Rascunho já gravado para este conteúdo: "Tentar de novo" reenvia o mesmo, sem duplicar. */
  const sentDraftRef = useRef<{ sig: string; id: string } | null>(null);

  // A conta usada da última vez já vem escolhida: quem calibra um livro inteiro usa sempre a mesma.
  const restoredConnection = useRef(false);
  useEffect(() => {
    if (restoredConnection.current || !connections) return;
    restoredConnection.current = true;
    let saved = "";
    try {
      saved = window.localStorage.getItem(LAST_CONNECTION_KEY) ?? "";
    } catch {
      /* sem armazenamento local: escolhe na mão */
    }
    if (saved && connections.some((c) => c.id === saved && c.target_user_id != null)) void changeConnection(saved);
  }, [connections]);

  async function changeConnection(id: string) {
    setConnectionId(id);
    try {
      if (id) window.localStorage.setItem(LAST_CONNECTION_KEY, id);
    } catch {
      /* idem */
    }
    setMethodologies([]);
    setMethodologyId("");
    setSteps([]);
    setDraft(null);
    if (!id) return;
    setLoadingDest(true);
    try {
      const items = (await listDestinationMethodologies(id)).items;
      setMethodologies(items);
      // Debate usa a metodologia de debate da conta (PROVAR): já vem escolhida quando existe.
      const provar = items.find((m) => /provar/i.test(`${m.slug ?? ""} ${m.name ?? ""}`));
      if (provar) {
        setMethodologyId(String(provar.id));
        setSteps(sortSteps((await listDestinationMethodologies(id, Number(provar.id))).steps ?? []));
      }
    } catch (e) {
      addToast({ title: "Falha ao listar as metodologias da conta", description: String(e), color: "danger" });
    } finally {
      setLoadingDest(false);
    }
  }

  async function changeMethodology(id: string) {
    setMethodologyId(id);
    setSteps([]);
    setDraft(null);
    if (!id || !connectionId) return;
    setLoadingDest(true);
    try {
      setSteps(sortSteps((await listDestinationMethodologies(connectionId, Number(id))).steps ?? []));
    } catch (e) {
      addToast({ title: "Falha ao listar as etapas", description: String(e), color: "danger" });
    } finally {
      setLoadingDest(false);
    }
  }

  async function ingestFiles(files: File[]) {
    setExtracting(true);
    try {
      let combined = "";
      for (const f of files) {
        const { text: extracted, filePath: path } = await uploadAndExtract(f);
        combined += (combined ? "\n\n" : "") + (files.length > 1 ? `--- ${f.name} ---\n${extracted}` : extracted);
        setFilePath(files.length === 1 ? path : null);
      }
      setText((prev) => (prev.trim() ? `${prev.trim()}\n\n${combined}` : combined));
      setFileNames((prev) => [...prev, ...files.map((f) => f.name)]);
    } catch (e) {
      addToast({ title: "Falha ao extrair", description: e instanceof Error ? e.message : String(e), color: "danger" });
    } finally {
      setExtracting(false);
    }
  }

  const anchorsReady =
    anchors.obra.trim() && anchors.tema.trim() && anchors.mocao.trim() && anchors.oponente_nome.trim() &&
    Number.isInteger(anchors.oponente_idade) && anchors.oponente_idade >= 8;
  const canProcess = Boolean(connectionId && bookSlug && steps.length > 0 && anchorsReady && text.trim());

  /** Processa o material com IA. Devolve o rascunho (e o manifesto), ou null se falhou. */
  async function handleProcess(): Promise<{ draft: DebateDraft; generator: GeneratorManifest | null } | null> {
    if (!canProcess) return null;
    setProcessing(true);
    try {
      const { result, generator: g, warnings } = await processDebateImport({ text, anchors, steps, connectionId });
      const next = mergeDebateAiResult(emptyDebateDraft(anchors, steps), result);
      setDraft(next);
      setGenerator(g);
      for (const w of warnings) addToast({ title: "Aviso", description: w, color: "warning" });
      return { draft: next, generator: g };
    } catch (e) {
      addToast({ title: "Falha ao processar", description: e instanceof Error ? e.message : String(e), color: "danger" });
      return null;
    } finally {
      setProcessing(false);
    }
  }

  /** Só gera, para ler e editar antes de enviar. */
  async function generateForReview() {
    const got = await handleProcess();
    if (got) setReviewOpen(true);
  }

  /**
   * O caminho curto: gera e, se nada impedir, cria na conta em seguida. Com pendência
   * (campo faltando, termo reservado), para no rascunho aberto para a pessoa corrigir.
   */
  async function generateAndSend() {
    setAutoRunning(true);
    try {
      const got = await handleProcess();
      if (!got) return;
      const blocking = [
        ...debateDraftIssues(got.draft, steps),
        ...findReservedTerms(debateBuyerTexts(got.draft)).filter((i) => i.nivel === "erro").map(describeBuyerTextIssue),
      ];
      if (blocking.length > 0) {
        setReviewOpen(true);
        addToast({
          title: "Gerado, mas ainda não enviado",
          description: `${blocking.length} ponto(s) para corrigir antes de enviar. O rascunho está aberto abaixo.`,
          color: "warning",
        });
        return;
      }
      await runSend(got.draft, got.generator);
    } finally {
      setAutoRunning(false);
    }
  }

  function askGenerateAndSend() {
    setConfirm({
      title: "Gerar e criar o debate nesta conta?",
      message: (
        <span className="flex flex-col gap-3">
          <DestinationSummary destinations={[{ connection }]} />
          <span>
            A IA monta a oponente, as etapas, os contra-argumentos e as regras a partir do material, e o roleplay é criado
            na conta em seguida. {theme
              ? `Entra no tema "${theme.name}" do app de Debates, despublicado: os alunos só veem depois de você publicar pelo quadro.`
              : "Debate avulso: não entra na estante do app de Debates."}
          </span>
        </span>
      ),
      confirmLabel: isProduction(connection) ? "Gerar e criar em produção" : "Gerar e criar",
      onConfirm: () => void generateAndSend(),
    });
  }

  /** Âncora editada depois de processar vale também no rascunho. */
  function updateAnchors(patch: Partial<DebateAnchors>) {
    setAnchors((a) => ({ ...a, ...patch }));
    setDraft((d) => (d ? { ...d, ...patch } : d));
  }
  const update = (patch: Partial<DebateDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  const book = findDebateBook(bookSlug);
  const theme = themeRef ? findDebateTheme(book, themeRef.theme_key) : null;

  /** O que foi gerado ou enviado vale para um livro, um tema e um lado: trocar qualquer um zera. */
  function resetGenerated() {
    setDraft(null);
    setSentSig(null);
    setSentMeta(null);
    setSentWarnings([]);
    sentDraftRef.current = null;
  }

  /** Trocar de livro solta o tema: o quadro, a obra e os códigos da BNCC passam a ser os do livro novo. */
  function applyBook(next: DebateBook) {
    const hadTheme = themeRef !== null;
    setBookSlug(next.slug);
    setThemeRef(null);
    setBncc(next.bncc_codes.join(", "));
    // Tema e moção do catálogo eram do livro anterior; os digitados à mão (debate avulso) ficam.
    // A obra digitada à mão também fica; só a vazia ou a do livro anterior é trocada.
    const previousObra = book?.obra ?? "";
    setAnchors((a) => ({
      ...a,
      obra: !a.obra.trim() || a.obra === previousObra ? next.obra : a.obra,
      ...(hadTheme ? { tema: "", mocao: "" } : {}),
    }));
    resetGenerated();
  }

  function pickBook(slug: string) {
    const next = findDebateBook(slug);
    if (!next || next.slug === bookSlug) return;
    // Na primeira escolha não há nada de outro livro na tela para perder.
    if (bookSlug && (draft || text.trim())) {
      setConfirm({
        title: `Trocar para "${next.title}"?`,
        message: draft
          ? "O rascunho que está na tela foi processado para outro livro e será descartado. O material colado continua: troque-o pelo material do livro novo antes de processar."
          : "O material colado continua na tela: confira se é o do livro novo antes de processar.",
        confirmLabel: "Trocar de livro",
        onConfirm: () => applyBook(next),
      });
      return;
    }
    applyBook(next);
  }

  /** Escolher um tema no quadro fixa obra, tema, moção e lado iguais aos do app de Debates. */
  function applyTheme(t: DebateTheme, side: StudentSide) {
    if (!book) return;
    setThemeRef({ book_slug: book.slug, theme_key: t.key });
    setBncc(book.bncc_codes.join(", "));
    setAnchors((a) => ({ ...a, obra: book.obra, tema: t.name, mocao: t.motion, lado_aluno: ladoAlunoFor(side) }));
    resetGenerated();
    requestAnimationFrame(() => debateCard.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  function pickTheme(t: DebateTheme, side: StudentSide) {
    const same = themeRef?.theme_key === t.key && studentSideFor(anchors.lado_aluno) === side;
    if (same) return;
    // O rascunho processado é de outro tema ou de outro lado: os argumentos não servem.
    if (draft || text.trim()) {
      setConfirm({
        title: `Calibrar "${t.name}" (${studentSideLabel(side).toLowerCase()})?`,
        message: draft
          ? "O rascunho que está na tela foi processado para outro tema ou outro lado e será descartado. O material colado continua: troque-o pelo material deste tema antes de processar."
          : "O material colado continua na tela: confira se é o deste tema antes de processar.",
        confirmLabel: "Trocar de tema",
        onConfirm: () => applyTheme(t, side),
      });
      return;
    }
    applyTheme(t, side);
  }

  const issues = useMemo(() => (draft ? debateDraftIssues(draft, steps) : []), [draft, steps]);
  const lint = useMemo(() => (draft ? findReservedTerms(debateBuyerTexts(draft)) : []), [draft]);
  const lintErrors = lint.filter((i) => i.nivel === "erro");
  const canSend = Boolean(draft) && issues.length === 0 && lintErrors.length === 0;
  const methodology = methodologies.find((m) => String(m.id) === methodologyId) ?? null;
  const connection = connections?.find((c) => c.id === connectionId) ?? null;

  // Fechar a aba ou sair pelo menu com o debate na tela perdia tudo: nada aqui é
  // gravado antes do envio.
  const draftSig = useMemo(() => (draft ? JSON.stringify(draft) : null), [draft]);
  const hasContent = Boolean(
    // A obra que veio só da escolha do livro não é conteúdo digitado.
    text.trim() || draft || (anchors.obra.trim() && anchors.obra !== book?.obra) || anchors.tema.trim() || anchors.mocao.trim(),
  );
  useUnsavedGuard(hasContent && !(sentSig !== null && sentSig === draftSig));

  async function runSend(draftArg?: DebateDraft, generatorArg?: GeneratorManifest | null) {
    // O envio automático passa o rascunho recém-gerado: o estado ainda não assentou.
    const draft = draftArg ?? draftState;
    const generatorToSend = generatorArg === undefined ? generator : generatorArg;
    if (!draft || !methodology) return;
    setSendOpen(true);
    setSendStatus("sending");
    setSendError(null);
    try {
      const debateMeta = themeRef ? { ...themeRef, bncc_codes: codes(bncc) } : null;
      const sig = JSON.stringify({ draft, difficulty, status, connectionId, methodologyId, debateMeta });
      const draftId =
        sentDraftRef.current?.sig === sig ? sentDraftRef.current.id : (await createDraftFromText({
        text,
        offerName: draft.titulo.trim() || `Debate · ${draft.tema}`,
        sourceType: filePath ? "file" : "paste",
        filePath,
        meta: fileNames.length ? { files: fileNames } : {},
        connectionId,
        scenario: {
          generation_mode: "debate",
          debate: draft,
          debate_meta: debateMeta,
          difficulty,
          methodology_slug: methodology.slug,
          role_play_status_id: status === NO_STATUS ? null : Number(status),
        },
        generator: generatorToSend,
        generationOutput: null,
      })).draftId;
      sentDraftRef.current = { sig, id: draftId };
      const res = await invokeExport([draftId]);
      if (res.failures.length > 0) throw new Error(res.failures.join("\n"));
      const caseSetupId = (res.results?.[0]?.caseSetupId ?? null) as number | null;
      setSentCaseSetup(caseSetupId);
      const first = (res.results?.[0] ?? {}) as { debateMeta?: "registered" | "failed" | "none"; warnings?: string[] };
      setSentMeta(first.debateMeta ?? null);
      setSentWarnings(Array.isArray(first.warnings) ? first.warnings : []);
      setBoardReload((n) => n + 1);
      setSentSig(JSON.stringify(draft));
      setSendStatus("success");
    } catch (e) {
      setSendError(e instanceof Error ? e.message : String(e));
      setSendStatus("error");
    }
  }

  /** O roleplay entrou na conta, mas o cadastro do tema falhou: tenta só o cadastro de novo. */
  const [retryingMeta, setRetryingMeta] = useState(false);
  async function retryMeta() {
    if (!draft || !themeRef || !sentCaseSetup) return;
    setRetryingMeta(true);
    try {
      await registerDebateMeta(connectionId, sentCaseSetup, {
        book_slug: themeRef.book_slug,
        theme_key: themeRef.theme_key,
        motion: draft.mocao.trim(),
        student_side: studentSideFor(draft.lado_aluno),
        bncc_codes: codes(bncc),
      });
      setSentMeta("registered");
      setBoardReload((n) => n + 1);
      addToast({ title: "Tema cadastrado", description: `Roleplay ${sentCaseSetup}, despublicado.`, color: "success" });
    } catch (e) {
      addToast({ title: "O cadastro do tema falhou de novo", description: e instanceof Error ? e.message : String(e), color: "danger" });
    } finally {
      setRetryingMeta(false);
    }
  }

  function askSend() {
    setConfirm({
      title: "Criar 1 roleplay de debate nesta conta?",
      message: (
        <span className="flex flex-col gap-3">
          <DestinationSummary destinations={[{ connection }]} />
          <span>
            Será criado <b>1 roleplay de debate</b> ({draft?.titulo.trim() || draft?.tema}): oferta, contexto,
            persona, {draft?.etapas.length} etapa(s), {(draft?.objecoes.length ?? 0) * 3} contra-argumento(s) nos
            três níveis e {draft?.guardrails.length} regra(s).
          </span>
          <span>
            {theme
              ? `Entra no tema "${theme.name}" do app de Debates, despublicado: os alunos só veem depois de você publicar pelo quadro.`
              : "Debate avulso: não entra na estante do app de Debates."}
          </span>
        </span>
      ),
      confirmLabel: isProduction(connection) ? "Criar em produção" : "Criar debate",
      onConfirm: () => void runSend(),
    });
  }

  const busy = processing || autoRunning || (sendOpen && sendStatus === "sending");
  // Este tema e este lado acabaram de ser criados: gerar de novo criaria outro roleplay.
  const justSent = sentSig !== null && sentSig === draftSig;
  const showReview = reviewOpen || issues.length > 0 || lintErrors.length > 0;

  return (
    <div className="flex flex-col gap-8 max-w-4xl">
      <PageHeader
        title="Debate"
        description="O aluno debate com uma oponente de IA a partir de um livro."
      />

      <Card className="p-5 sm:p-8 flex flex-col gap-6">
        <SectionTitle title="1. Conta" />
        <ConnectionPicker
          connections={connections}
          value={connectionId}
          onChange={(id) => void changeConnection(id)}
          loadError={connectionsError}
          onRetry={reloadConnections}
          isRequired
          sideBySide
        />
        <details className="text-sm">
          <summary className="cursor-pointer text-slate-500 hover:text-slate-700">
            Opções da conta{methodology ? ` · ${methodology.name}` : ""}
          </summary>
          <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-x-4 gap-y-6">
          <Select
            label="Metodologia"
            labelPlacement="outside-top"
            placeholder={connectionId ? (loadingDest ? "Carregando…" : "Escolha a metodologia") : "Escolha a conta antes"}
            isDisabled={!connectionId || methodologies.length === 0}
            selectedKeys={methodologyId ? [methodologyId] : []}
            onSelectionChange={(k) => void changeMethodology(String(Array.from(k)[0] ?? ""))}
            radius="sm"
            variant="bordered"
            classNames={managerSelectClassNames}
            description={steps.length > 0 ? `Etapas: ${steps.map((s) => s.name).join(" · ")}` : undefined}
          >
            {methodologies.map((m) => (
              <SelectItem key={String(m.id)} textValue={m.name}>
                {m.name}
              </SelectItem>
            ))}
          </Select>
          <Select
            label="Dificuldade"
            labelPlacement="outside-top"
            selectedKeys={[difficulty]}
            onSelectionChange={(k) => setDifficulty(String(Array.from(k)[0] ?? "medium"))}
            radius="sm"
            variant="bordered"
            classNames={managerSelectClassNames}
          >
            {DIFFICULTIES.map((d) => (
              <SelectItem key={d.key}>{d.label}</SelectItem>
            ))}
          </Select>
          <Select
            label="Status na conta"
            labelPlacement="outside-top"
            selectedKeys={[status]}
            onSelectionChange={(k) => setStatus(String(Array.from(k)[0] ?? NO_STATUS))}
            radius="sm"
            variant="bordered"
            classNames={managerSelectClassNames}
          >
            {ROLE_PLAY_STATUSES.map((s) => (
              <SelectItem key={s.id == null ? NO_STATUS : String(s.id)} textValue={`${s.label} — ${s.hint}`} description={s.hint}>
                {s.label}
              </SelectItem>
            ))}
          </Select>
          </div>
        </details>
        {connectionId && !loadingDest && steps.length === 0 && (
          <p className="rounded-sm bg-amber-50 p-3 text-sm text-amber-900">
            Esta conta não tem a metodologia de debate (PROVAR) escolhida. Abra &quot;Opções da conta&quot; e escolha a metodologia.
          </p>
        )}
      </Card>

      <Card className="p-5 sm:p-8 flex flex-col gap-6">
        <SectionTitle title="2. Livro e tema" />
        <div>
          <Select
            label="Livro"
            labelPlacement="outside-top"
            placeholder="Escolha o livro"
            isRequired
            disallowEmptySelection
            selectedKeys={bookSlug ? [bookSlug] : []}
            onSelectionChange={(k) => pickBook(String(Array.from(k)[0] ?? ""))}
            radius="sm"
            variant="bordered"
            classNames={managerSelectClassNames}
          >
            {DEBATE_BOOKS.map((b) => (
              <SelectItem key={b.slug} textValue={`${b.title}, de ${b.author}`} description={b.author}>
                {b.title}
              </SelectItem>
            ))}
          </Select>
        </div>
        {book ? (
          <CalibrationBoard
            connection={connection}
            book={book}
            selected={themeRef ? { theme_key: themeRef.theme_key, side: studentSideFor(anchors.lado_aluno) } : null}
            onPick={pickTheme}
            reloadKey={boardReload}
            onConfirm={setConfirm}
          />
        ) : (
          <p className="rounded-sm border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">
            Escolha o livro para ver os temas.
          </p>
        )}
      </Card>

      <div ref={debateCard} className="scroll-mt-4" />

      <Card className="p-5 sm:p-8 flex flex-col gap-6">
        <SectionTitle title="3. Material" />
        {theme ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-sm border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900">
            <span>
              <b>{theme.name}</b> · {studentSideLabel(studentSideFor(anchors.lado_aluno)).toLowerCase()} · moção: “{theme.motion}”
            </span>
            <button type="button" className="text-xs font-medium underline" onClick={() => setThemeRef(null)}>
              Soltar do catálogo
            </button>
          </div>
        ) : book ? (
          <p className="rounded-sm border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">
            Sem tema do quadro, o debate é avulso: não aparece no app de Debates.
          </p>
        ) : null}
        <Textarea value={text} onValueChange={setText} minRows={6} radius="sm" variant="bordered"
          placeholder="Cole o material deste tema e deste lado" classNames={{ input: "h-48 overflow-y-auto resize-y" }} />
        <div className="grid grid-cols-1 md:grid-cols-4 gap-x-4 gap-y-6">
          <div className="md:col-span-2">
          <Input label="Nome da oponente" labelPlacement="outside" value={anchors.oponente_nome}
            onValueChange={(v) => updateAnchors({ oponente_nome: v })} radius="sm" variant="bordered" classNames={field} />
          </div>
          <Input label="Idade" labelPlacement="outside" type="number" value={String(anchors.oponente_idade)}
            onValueChange={(v) => updateAnchors({ oponente_idade: Number(v) })} radius="sm" variant="bordered" classNames={field} />
        <Select
          label="Gênero da oponente"
          labelPlacement="outside-top"
          selectedKeys={[anchors.oponente_genero]}
          onSelectionChange={(k) => updateAnchors({ oponente_genero: String(Array.from(k)[0]) === "masculino" ? "masculino" : "feminino" })}
          radius="sm"
          variant="bordered"
          classNames={managerSelectClassNames}
                  >
          <SelectItem key="feminino">Feminino</SelectItem>
          <SelectItem key="masculino">Masculino</SelectItem>
        </Select>
        </div>
        <details className="text-sm" open={!theme}>
          <summary className="cursor-pointer text-slate-500 hover:text-slate-700">Detalhes</summary>
          <div className="mt-4 flex flex-col gap-6">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Input label="Obra" labelPlacement="outside" placeholder='"Título", de Autor' value={anchors.obra}
            onValueChange={(v) => updateAnchors({ obra: v })} radius="sm" variant="bordered" classNames={field} isReadOnly={Boolean(theme)} />
          <Input label="Tema" labelPlacement="outside" placeholder="Ex.: Terceirização da culpa" value={anchors.tema}
            onValueChange={(v) => updateAnchors({ tema: v })} radius="sm" variant="bordered" classNames={field} isReadOnly={Boolean(theme)} />
        </div>
        <Input label="Moção" labelPlacement="outside" placeholder="A frase que um lado sustenta e o outro contesta"
          value={anchors.mocao} onValueChange={(v) => updateAnchors({ mocao: v })} radius="sm" variant="bordered" classNames={field}
          isReadOnly={Boolean(theme)} />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Select
            label="Lado do aluno"
            labelPlacement="outside-top"
            selectedKeys={[anchors.lado_aluno]}
            onSelectionChange={(k) => updateAnchors({ lado_aluno: String(Array.from(k)[0]) === "a_favor" ? "a_favor" : "contra" })}
            radius="sm"
            variant="bordered"
            classNames={managerSelectClassNames}
          >
            <SelectItem key="contra">Contesta a moção</SelectItem>
            <SelectItem key="a_favor">Sustenta a moção</SelectItem>
          </Select>
              {theme && (
          <Input label="Códigos da BNCC" labelPlacement="outside" value={bncc} onValueChange={setBncc}
            description="Separados por vírgula." radius="sm" variant="bordered" classNames={field} />
              )}
            </div>
          </div>
        </details>
        <div className="flex flex-wrap items-center gap-3">
          <input ref={fileInput} type="file" multiple accept=".pdf,.docx,.md" className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              if (files.length) void ingestFiles(files);
              e.target.value = "";
            }} />
          <Button variant="secondary" onPress={() => fileInput.current?.click()} isLoading={extracting}
            startContent={!extracting ? <ArrowUpTrayIcon className="w-4 h-4" /> : undefined}>
            Enviar arquivo
          </Button>
          {fileNames.length > 0 && <span className="text-xs text-slate-500">{fileNames.join(", ")}</span>}
          <div className="flex-1" />
          <Button variant="link" onPress={() => void generateForReview()} isDisabled={!canProcess || busy || justSent}>
            Gerar e revisar antes
          </Button>
          <Button onPress={askGenerateAndSend} isDisabled={!canProcess || busy || justSent} isLoading={processing || autoRunning}
            startContent={!(processing || autoRunning) ? <SparklesIcon className="w-4 h-4" /> : undefined}>
            {processing ? "Gerando…" : "Gerar e enviar"}
          </Button>
        </div>
        {!canProcess && !busy && (
          <p className="text-xs text-slate-500">
            Falta: {[
              !connectionId && "a conta",
              !bookSlug && "o livro",
              connectionId && steps.length === 0 && "a metodologia da conta",
              !(anchors.obra.trim() && anchors.tema.trim() && anchors.mocao.trim()) && "o tema",
              !anchors.oponente_nome.trim() && "o nome da oponente",
              !text.trim() && "o material",
            ].filter(Boolean).join(", ")}.
          </p>
        )}
        {justSent && (
          <p className="text-sm text-emerald-800">
            Criado{sentCaseSetup ? `: roleplay ${sentCaseSetup}` : ""}. Para o próximo, escolha outro tema ou lado no quadro.
          </p>
        )}
        {processing && (
          <p className="text-xs text-slate-500">
            Costuma levar de um a dois minutos.
          </p>
        )}
      </Card>

      {draft && (
        <details open={showReview} onToggle={(e) => setReviewOpen((e.target as HTMLDetailsElement).open)}
          className="flex flex-col gap-6">
          <summary className="cursor-pointer rounded-sm border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-700">
            O que foi gerado: {draft.titulo.trim() || draft.tema} · {draft.etapas.length} etapa(s), {draft.objecoes.length}{" "}
            contra-argumento(s), {draft.guardrails.length} regra(s)
            <span className="ml-2 font-normal text-slate-500">(abrir para ler e editar)</span>
          </summary>
          <div className="mt-6 flex flex-col gap-6">
          <Card className="p-4 sm:p-6 flex flex-col gap-4">
            <SectionTitle title="Roleplay" />
            <Input label="Título" labelPlacement="outside" value={draft.titulo} onValueChange={(v) => update({ titulo: v })}
              radius="sm" variant="bordered" classNames={field} />
            <Textarea label="Descrição para o aluno" labelPlacement="outside" value={draft.descricao}
              onValueChange={(v) => update({ descricao: v })} minRows={4} radius="sm" variant="bordered" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Input label="Objetivo" labelPlacement="outside" value={draft.objetivo} onValueChange={(v) => update({ objetivo: v })}
                radius="sm" variant="bordered" classNames={field} />
              <Input label="Palavras-chave" labelPlacement="outside" value={draft.palavras_chave}
                onValueChange={(v) => update({ palavras_chave: v })} radius="sm" variant="bordered" classNames={field} />
            </div>
            <Textarea label="Critérios de sucesso (um por linha)" labelPlacement="outside" value={draft.criterios_sucesso.join("\n")}
              onValueChange={(v) => update({ criterios_sucesso: lines(v) })} minRows={3} radius="sm" variant="bordered" />
          </Card>

          <Card className="p-4 sm:p-6 flex flex-col gap-4">
            <SectionTitle title={`Oponente: ${draft.oponente_nome}`} />
            <Input label="Descrição" labelPlacement="outside" value={draft.oponente_descricao}
              onValueChange={(v) => update({ oponente_descricao: v })} radius="sm" variant="bordered" classNames={field} />
            <Input label="Papel no debate" labelPlacement="outside" value={draft.oponente_papel}
              onValueChange={(v) => update({ oponente_papel: v })} radius="sm" variant="bordered" classNames={field} />
            <Textarea label="Personalidade, caso e camadas" labelPlacement="outside" value={draft.oponente_personalidade}
              onValueChange={(v) => update({ oponente_personalidade: v })} minRows={12} radius="sm" variant="bordered"
              classNames={{ input: "h-96 overflow-y-auto resize-y" }} />
            <Textarea label="O que ela já sabe antes de começar" labelPlacement="outside" value={draft.conhecimento_previo}
              onValueChange={(v) => update({ conhecimento_previo: v })} minRows={3} radius="sm" variant="bordered" />
            <Checkbox isSelected={Boolean(draft.sem_voz)} onValueChange={(v) => update({ sem_voz: v })} size="sm">
              Sem voz própria (o agente usa a voz padrão do roleplay)
            </Checkbox>
          </Card>

          <Card className="p-4 sm:p-6 flex flex-col gap-4">
            <SectionTitle title="O que o aluno lê antes de começar" />
            <Textarea label="Instrução ao aluno" labelPlacement="outside" value={draft.instrucao_aluno}
              onValueChange={(v) => update({ instrucao_aluno: v })} minRows={2} radius="sm" variant="bordered" />
            <TopicList label="Cartão do aluno" items={draft.briefing} onChange={(briefing) => update({ briefing })} />
          </Card>

          <Card className="p-4 sm:p-6 flex flex-col gap-6">
            <SectionTitle title="Etapas" />
            {draft.etapas.map((e, i) => (
              <div key={e.ordem} className="flex flex-col gap-3 border-t border-slate-200 pt-4 first:border-t-0 first:pt-0">
                <p className="text-base font-medium text-slate-800">{e.ordem}. {e.nome}</p>
                <TopicList
                  label={`Regras da oponente, etapa ${e.ordem}`}
                  items={e.regras}
                  onChange={(regras) => update({ etapas: draft.etapas.map((x, j) => (j === i ? { ...x, regras } : x)) })}
                />
                <Input label="Foco do aluno" labelPlacement="outside" value={e.foco_aluno}
                  onValueChange={(v) => update({ etapas: draft.etapas.map((x, j) => (j === i ? { ...x, foco_aluno: v } : x)) })}
                  radius="sm" variant="bordered" classNames={field} />
                <Textarea label="Primeiras falas (uma por linha; sorteia uma)" labelPlacement="outside" value={e.primeiras_falas.join("\n")}
                  onValueChange={(v) => update({ etapas: draft.etapas.map((x, j) => (j === i ? { ...x, primeiras_falas: lines(v) } : x)) })}
                  minRows={3} radius="sm" variant="bordered" />
              </div>
            ))}
          </Card>

          <Card className="p-4 sm:p-6 flex flex-col gap-4">
            <SectionTitle title="Contra-argumentos" hint="“Quando ceder” nunca é dito ao aluno." />
            <ObjectionListEditor
              items={draft.objecoes.map((o) => ({ ...o, tipo: "" }))}
              onChange={(next) => update({ objecoes: next.map((o) => ({ titulo: o.titulo, fala_exemplo: o.fala_exemplo, detalhes: o.detalhes, ceder_se: o.ceder_se })) })}
              showDetails
              newItem={() => ({ titulo: "", tipo: "", fala_exemplo: "", detalhes: "", ceder_se: "" })}
            />
          </Card>

          <Card className="p-4 sm:p-6 flex flex-col gap-4">
            <SectionTitle title="Regras" hint="As de segurança e idade a plataforma já põe." />
            <GuardrailListEditor items={draft.guardrails} onChange={(guardrails) => update({ guardrails })} editableNames
              newItem={() => ({ nome: "", instrucao: "" })} />
          </Card>

          <Card className="p-4 sm:p-6 flex flex-col gap-3">
            <SectionTitle title="Avaliação no feedback" />
            <div className="flex flex-wrap gap-4">
              {DEBATE_FEEDBACK_MODULES.map((m) => (
                <Checkbox key={m.key} size="sm" isSelected={draft.feedback_modulos[m.key]}
                  onValueChange={(v) => update({ feedback_modulos: { ...draft.feedback_modulos, [m.key]: v } })}>
                  {m.label}
                </Checkbox>
              ))}
            </div>
          </Card>

          {(issues.length > 0 || lint.length > 0) && (
            <div className="flex flex-col gap-1 rounded-sm bg-red-50 p-4 text-sm text-red-800">
              <p className="font-medium">Antes de enviar</p>
              {issues.map((i, k) => <p key={`i${k}`}>{i}</p>)}
              {lint.map((i, k) => (
                <p key={`l${k}`} className={i.nivel === "aviso" ? "text-amber-800" : undefined}>
                  {i.nivel === "aviso" ? "Aviso: " : ""}{describeBuyerTextIssue(i)}
                </p>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-4">
            <Button onPress={askSend} isDisabled={!canSend || busy}>
              {sentCaseSetup ? "Enviar de novo (cria outro roleplay)" : "Enviar debate"}
            </Button>
          </div>
          </div>
        </details>
      )}

      <ConfirmDialog config={confirm} onClose={() => setConfirm(null)} />
      <SendStatusModal
        open={sendOpen}
        status={sendStatus}
        errorMessage={sendError}
        onRetry={() => void runSend()}
        onClose={() => setSendOpen(false)}
        sendingLabel="Criando o debate na conta de destino…"
        successTitle={sentCaseSetup ? `Debate criado: roleplay ${sentCaseSetup}` : "Debate criado"}
        successHint={
          sentMeta === "registered"
            ? "Entrou no tema, despublicado. Teste a oponente e publique pelo quadro da calibragem."
            : sentMeta === "failed"
              ? "O roleplay foi criado, mas o tema não entrou no catálogo do app de Debates. Veja o aviso na tela."
              : "O rascunho está na Biblioteca."
        }
      />
      {sendStatus === "success" && !sendOpen && (
        <div className="flex flex-col gap-2 text-sm text-slate-600">
          <p>
            Enviado{sentCaseSetup ? `: roleplay ${sentCaseSetup}` : ""}. Veja na{" "}
            <Link href="/biblioteca" className="text-[#2E63CD] hover:underline">Biblioteca</Link>.
            {sentMeta === "registered" && " O tema aparece no quadro como \"Em calibragem\": teste a oponente e publique por lá."}
          </p>
          {sentMeta === "failed" && themeRef && sentCaseSetup && (
            <div className="flex flex-wrap items-center gap-3 rounded-sm bg-red-50 p-3 text-red-800">
              <span>
                O roleplay {sentCaseSetup} está na conta, mas não entrou no tema: ele não aparece no quadro nem no app de
                Debates. Não envie de novo (criaria outro roleplay); refaça só o cadastro.
              </span>
              <Button variant="secondary" size="sm" onPress={() => void retryMeta()} isLoading={retryingMeta}>
                Cadastrar o tema de novo
              </Button>
            </div>
          )}
          {sentWarnings.length > 0 && (
            <div className="rounded-sm bg-amber-50 p-3 text-amber-900">
              <p className="font-medium">Avisos do envio</p>
              {sentWarnings.map((w, i) => <p key={i}>{w}</p>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
