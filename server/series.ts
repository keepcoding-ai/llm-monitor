// A série única normalizada: um registro por resposta de modelo (Claude Code)
// ou por modelo-por-turno (Soul). Append-only em state/collector/series.jsonl,
// resumida em memória para os derivados.
//
// Memória: o heap não cresce com o arquivo nem com o ritmo de uso. Em memória ficam
//  - as respostas cruas só das últimas RAW_MS (sessões recentes, inclinação de 12 h, última hora);
//  - antes disso, um agregado por hora × (fonte, modelo, projeto, conta, plataforma, subagente)
//    — alguns milhares de linhas para 35 dias, em vez de centenas de milhares de respostas;
//  - fora do heap (ArrayBuffer), o dedupe por hash e o par (ts, custo) do Claude Code próprio,
//    que o "Cabe?" soma entre leituras oficiais com precisão de milissegundo.
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { P, appendJsonl, readJson, type PriceTable } from "./store.ts";

export type UsageRecord = {
  /** chave de deduplicação: message.id (CC) ou session:turn:model (Soul) */
  id: string;
  ts: number;
  source: "claude-code" | "soul";
  account: string;
  model: string;
  project: string;
  session: string;
  /** subagente (sidechain) */
  side: boolean;
  /** chamada feita pela própria plataforma */
  platform: boolean;
  input: number;
  output: number;
  cacheWrite: number;
  cacheWrite1h: number;
  cacheRead: number;
  thinking: number;
  webSearch: number;
  /** custo equivalente API em USD; null = sem preço conhecido */
  cost: number | null;
  /** quem precificou: tabela do app ou a do Soul */
  priceTable: string;
  /** só no agregado horário: quantas respostas ele soma (ausente = 1) */
  n?: number;
  /** só no agregado horário: ts da última resposta somada (`ts` é o da primeira) */
  tsMax?: number;
};

const H = 3600_000;
const D = 24 * H;

/** Só a janela quente fica em memória: o derive nunca olha além de ~31 dias (série diária de 30 dias).
 *  O arquivo series.jsonl segue completo em disco. */
export const RETENTION_MS = 35 * D;
/** Respostas cruas (com sessão e ts exato): a inclinação de 12 h é o que olha mais longe nelas. */
export const RAW_MS = 13 * H;

/** total de linhas na série (disco), inclusive as que saíram da memória — é o que o painel mostra. */
export const stats = { total: 0 };

/** cyrb53 (hash não criptográfico, 53 bits). */
export function hashId(str: string): number {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Conjunto de hashes de 53 bits fora do heap (endereçamento aberto em Float64Array), com o ts de cada
 *  um para expirar junto com a janela quente. Colisão de hash: ~n²/2^54 — um registro perdido, nunca duplicado. */
class HashWindow {
  private keys = new Float64Array(1 << 16);
  private times = new Float64Array(1 << 16);
  private count = 0;
  get size(): number {
    return this.count;
  }
  private slot(h: number): number {
    const mask = this.keys.length - 1;
    let i = (h ^ (h / 4294967296)) & mask;
    while (this.keys[i] !== 0 && this.keys[i] !== h) i = (i + 1) & mask;
    return i;
  }
  has(h: number): boolean {
    return this.keys[this.slot(h + 1)] !== 0; // +1: o 0 marca vaga livre
  }
  add(h: number, ts: number): void {
    const k = h + 1;
    const i = this.slot(k);
    if (this.keys[i] !== 0) return;
    this.keys[i] = k;
    this.times[i] = ts;
    if (++this.count * 2 > this.keys.length) this.rebuild(this.keys.length * 2, -Infinity);
  }
  /** Solta os hashes de registros com ts < cutoff (e encolhe a tabela quando sobra muito). */
  prune(cutoff: number): void {
    let alive = 0;
    for (let i = 0; i < this.keys.length; i++) if (this.keys[i] !== 0 && this.times[i] >= cutoff) alive++;
    if (alive === this.count) return;
    let cap = 1 << 16;
    while (alive * 2 > cap) cap *= 2;
    this.rebuild(cap, cutoff);
  }
  clear(): void {
    this.keys = new Float64Array(1 << 16);
    this.times = new Float64Array(1 << 16);
    this.count = 0;
  }
  private rebuild(cap: number, cutoff: number): void {
    const ok = this.keys, ot = this.times;
    this.keys = new Float64Array(cap);
    this.times = new Float64Array(cap);
    this.count = 0;
    for (let i = 0; i < ok.length; i++) {
      if (ok[i] === 0 || ot[i] < cutoff) continue;
      const j = this.slot(ok[i]);
      this.keys[j] = ok[i];
      this.times[j] = ot[i];
      this.count++;
    }
  }
}
/** Dedupe dos registros da janela quente. Registro mais velho que ela vai ao disco sem dedupe em memória. */
export const seen = new HashWindow();

/** Colunas fora do heap (ArrayBuffer), uma linha por resposta, ordenadas por ts sob demanda
 *  (o series.jsonl do backfill vem fora de ordem: inserir no lugar seria quadrático). */
class TsColumns {
  ts = new Float64Array(1 << 14);
  f: Float64Array[];
  u: Uint32Array[];
  len = 0;
  private sorted = true;
  constructor(nf: number, nu: number) {
    this.f = Array.from({ length: nf }, () => new Float64Array(1 << 14));
    this.u = Array.from({ length: nu }, () => new Uint32Array(1 << 14));
  }
  push(t: number, f: number[], u: number[]): void {
    if (this.len === this.ts.length) this.resize(this.ts.length * 2);
    if (this.len && t < this.ts[this.len - 1]) this.sorted = false;
    const i = this.len++;
    this.ts[i] = t;
    for (let k = 0; k < f.length; k++) this.f[k][i] = f[k];
    for (let k = 0; k < u.length; k++) this.u[k][i] = u[k];
  }
  private resize(cap: number): void {
    const grow = <A extends Float64Array | Uint32Array>(x: A): A => {
      const y = new (x.constructor as { new (n: number): A })(cap);
      y.set(x.subarray(0, Math.min(this.len, cap)));
      return y;
    };
    this.ts = grow(this.ts);
    this.f = this.f.map(grow);
    this.u = this.u.map(grow);
  }
  sort(): void {
    if (this.sorted) return;
    const n = this.len, ts = this.ts;
    const idx = new Uint32Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    idx.sort((i, j) => ts[i] - ts[j]);
    const perm = <A extends Float64Array | Uint32Array>(x: A): A => {
      const y = new (x.constructor as { new (n: number): A })(x.length);
      for (let i = 0; i < n; i++) y[i] = x[idx[i]];
      return y;
    };
    this.ts = perm(this.ts);
    this.f = this.f.map(perm);
    this.u = this.u.map(perm);
    this.sorted = true;
  }
  /** Primeira linha com ts >= t (strict: ts > t). Ordena antes, se preciso. */
  lower(t: number, strict = false): number {
    this.sort();
    let lo = 0, hi = this.len;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (strict ? this.ts[m] <= t : this.ts[m] < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  }
  prune(cutoff: number): void {
    const i = this.lower(cutoff);
    if (i === 0) return;
    this.ts.copyWithin(0, i, this.len);
    for (const x of this.f) x.copyWithin(0, i, this.len);
    for (const x of this.u) x.copyWithin(0, i, this.len);
    this.len -= i;
    let cap = 1 << 14;
    while (cap < this.len * 2) cap *= 2;
    if (cap < this.ts.length / 2) this.resize(cap); // devolve memória quando a janela esvazia
  }
  clear(): void {
    this.len = 0;
    this.sorted = true;
  }
}

/** (ts, custo) das respostas do Claude Code próprio (fora da plataforma): o "Cabe?" soma o custo entre
 *  duas leituras oficiais quaisquer, com precisão de resposta. */
const ownCost = new TsColumns(1, 0);
/** Custo do Claude Code próprio com a < ts <= b (e ts >= from), exato por resposta. */
export function ownCostBetween(a: number, b: number, from = -Infinity): number {
  const i = from > a ? ownCost.lower(from) : ownCost.lower(a, true);
  const j = ownCost.lower(b, true);
  const c = ownCost.f[0]; // depois do lower (que ordena e troca os arrays)
  let s = 0;
  for (let k = i; k < j; k++) s += c[k];
  return s;
}

/** O que foi resumido nos agregados horários, resposta a resposta (ts, custo, tokens, agregado), fora do heap:
 *  só serve para cortar exato um agregado que atravessa a borda de uma janela (7 dias, 28 dias, semana...). */
const detail = new TsColumns(1, 6); // f: custo (NaN = sem preço); u: input, output, cacheWrite, cacheRead, thinking, id do agregado

// strings de baixa cardinalidade (conta, modelo, projeto, sessão) compartilham uma instância
const pool = new Map<string, string>();
const intern = (v: string): string => {
  let x = pool.get(v);
  if (x === undefined) pool.set(v, (x = v));
  return x;
};

/** Respostas cruas das últimas RAW_MS (ordenadas por ts sob demanda). */
let raw: UsageRecord[] = [];
let rawSorted = true;
/** Agregados horários (tudo antes de rawCut). A chave separa a sessão só nas chamadas da plataforma
 *  (o painel conta as sessões dela hoje); nas demais a sessão só é lida nas respostas cruas. */
const buckets = new Map<string, UsageRecord & { bid: number }>();
const byBid = new Map<number, UsageRecord>();
let nextBid = 1;
/** Início (hora cheia) da faixa de respostas cruas: antes dele, tudo está nos agregados. */
let rawCut = 0;
let view: UsageRecord[] = [];
let dirty = true;

const bucketKey = (r: UsageRecord) =>
  `${Math.floor(r.ts / H)}|${r.source}|${r.model}|${r.project}|${r.account}|${r.platform ? 1 : 0}|${r.side ? 1 : 0}|${r.platform ? r.session : ""}`;

function fold(r: UsageRecord): void {
  const k = bucketKey(r);
  let b = buckets.get(k);
  if (!b) {
    b = {
      id: "", ts: r.ts, tsMax: r.ts, n: 1, bid: nextBid++,
      source: intern(r.source) as UsageRecord["source"], account: intern(r.account), model: intern(r.model), project: intern(r.project),
      session: r.platform ? intern(r.session) : "", side: r.side, platform: r.platform,
      input: r.input, output: r.output, cacheWrite: r.cacheWrite, cacheWrite1h: r.cacheWrite1h, cacheRead: r.cacheRead,
      thinking: r.thinking, webSearch: r.webSearch, cost: r.cost, priceTable: "",
    };
    buckets.set(k, b);
    byBid.set(b.bid, b);
  } else {
    b.n! += 1;
    if (r.ts < b.ts) b.ts = r.ts;
    if (r.ts > b.tsMax!) b.tsMax = r.ts;
    b.input += r.input;
    b.output += r.output;
    b.cacheWrite += r.cacheWrite;
    b.cacheWrite1h += r.cacheWrite1h;
    b.cacheRead += r.cacheRead;
    b.thinking += r.thinking;
    b.webSearch += r.webSearch;
    b.cost = b.cost == null && r.cost == null ? null : (b.cost ?? 0) + (r.cost ?? 0);
  }
  detail.push(r.ts, [r.cost ?? NaN], [r.input, r.output, r.cacheWrite, r.cacheRead, r.thinking, b.bid]);
}

function compact(r: UsageRecord): UsageRecord {
  r.id = ""; // o id só serve ao dedupe (hash em `seen`); nenhum derivado o lê
  r.source = intern(r.source) as UsageRecord["source"];
  r.account = intern(r.account);
  r.model = intern(r.model);
  r.project = intern(r.project);
  r.session = intern(r.session);
  r.priceTable = intern(r.priceTable);
  return r;
}

/** Guarda um registro novo da janela quente (já deduplicado). */
function keep(r: UsageRecord): void {
  if (r.source === "claude-code" && !r.platform) ownCost.push(r.ts, [r.cost ?? 0], []);
  if (r.ts < rawCut) fold(r);
  else {
    if (raw.length && r.ts < raw[raw.length - 1].ts) rawSorted = false;
    raw.push(compact(r));
  }
  dirty = true;
}

function sortRaw(): void {
  if (rawSorted) return;
  raw.sort((a, b) => a.ts - b.ts);
  rawSorted = true;
}

/**
 * A série quente que os derivados leem, em ordem de ts: agregados horários (com `n` e `tsMax`) e depois
 * as respostas cruas. Um agregado conta como uma linha com `ts` da sua primeira resposta.
 */
export function hotRecords(): UsageRecord[] {
  if (dirty) {
    sortRaw();
    view = [...buckets.values()].sort((a, b) => a.ts - b.ts);
    for (const r of raw) view.push(r);
    dirty = false;
  }
  return view;
}

/** Corte exato de um agregado: só as respostas dele com a <= ts < b. */
function partials(a: number, b: number): UsageRecord[] {
  const out = new Map<number, UsageRecord>();
  detail.sort(); // antes de pegar as colunas: ordenar troca os arrays
  const [cost] = detail.f;
  const [inp, outp, cw, cr, th, bid] = detail.u;
  for (let i = detail.lower(a), end = detail.lower(b); i < end; i++) {
    const t = detail.ts[i];
    let p = out.get(bid[i]);
    if (!p) {
      const src = byBid.get(bid[i]);
      if (!src) continue;
      out.set(bid[i], (p = { ...src, ts: t, tsMax: t, n: 0, input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, thinking: 0, webSearch: 0, cost: null }));
    }
    p.n! += 1;
    p.tsMax = t; // detail está em ordem de ts
    p.input += inp[i];
    p.output += outp[i];
    p.cacheWrite += cw[i];
    p.cacheRead += cr[i];
    p.thinking += th[i];
    if (!Number.isNaN(cost[i])) p.cost = (p.cost ?? 0) + cost[i];
  }
  return [...out.values()];
}

/**
 * Registros com a <= ts < b, em ordem de ts, exatos: um agregado horário que atravessa a ou b entra
 * só com as respostas dentro do intervalo (cortado pelo detalhe fora do heap).
 */
export function hotRange(a: number, b = Infinity): UsageRecord[] {
  const all = hotRecords();
  const ha = Math.floor(a / H) * H; // a hora de `a` pode ter agregado atravessando
  let lo = 0, hi = all.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (all[m].ts < ha) lo = m + 1;
    else hi = m;
  }
  const out: UsageRecord[] = [];
  let cut = false;
  for (let i = lo; i < all.length; i++) {
    const r = all[i];
    if (r.ts >= b) break;
    if (r.n === undefined) {
      if (r.ts >= a) out.push(r);
      continue;
    }
    const hs = Math.floor(r.ts / H) * H;
    if (hs >= a && hs + H <= b) out.push(r); // agregado inteiro dentro
    else cut = true; // atravessa a borda: entra pelo detalhe
  }
  if (!cut) return out;
  const edges = new Set<number>();
  if (a % H) edges.add(ha);
  if (Number.isFinite(b) && b % H) edges.add(Math.floor(b / H) * H);
  for (const h of edges) out.push(...partials(Math.max(a, h), Math.min(b, h + H)));
  return out.sort((x, y) => x.ts - y.ts);
}

/** Lê series.jsonl em fluxo (nunca o arquivo inteiro como string) e retém só o resumo da janela quente. */
export async function loadSeries(now = Date.now()): Promise<void> {
  rawCut = Math.floor((now - RAW_MS) / H) * H;
  dirty = true;
  if (!existsSync(P.series)) return;
  const cutoff = now - RETENTION_MS;
  const rl = createInterface({ input: createReadStream(P.series, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let r: UsageRecord;
    try {
      r = JSON.parse(line) as UsageRecord;
    } catch {
      continue; // última linha rasgada durante append
    }
    stats.total++;
    if (r.ts < cutoff) continue;
    const h = hashId(r.id);
    if (seen.has(h)) continue;
    seen.add(h, r.ts);
    keep(r);
  }
}

/** Solta da memória o que saiu da janela quente e resume em agregados horários o que saiu da faixa crua
 *  (chamado a cada ciclo). Devolve quantas respostas cruas foram resumidas ou soltas. */
export function trimSeries(now = Date.now()): number {
  const cutoff = now - RETENTION_MS;
  const cut = Math.floor((now - RAW_MS) / H) * H;
  let n = 0;
  if (cut > rawCut) {
    rawCut = cut;
    sortRaw();
    while (n < raw.length && raw[n].ts < rawCut) n++;
    for (let i = 0; i < n; i++) if (raw[i].ts >= cutoff) fold(raw[i]);
    if (n) raw = raw.slice(n);
    dirty = true;
  }
  for (const [k, b] of buckets) {
    if (b.tsMax! < cutoff) {
      buckets.delete(k);
      byBid.delete(b.bid);
      dirty = true;
    }
  }
  seen.prune(cutoff);
  ownCost.prune(cutoff);
  detail.prune(cutoff);
  return n;
}

export function addRecords(rows: UsageRecord[]): number {
  const cutoff = Date.now() - RETENTION_MS;
  const fresh = rows.filter((r) => {
    const h = hashId(r.id);
    if (seen.has(h)) return false;
    // fora da janela quente: vai ao disco mas não é retido (não há como deduplicar sem o id em memória)
    if (r.ts >= cutoff) seen.add(h, r.ts);
    return true;
  });
  if (fresh.length === 0) return 0;
  appendJsonl(P.series, fresh);
  stats.total += fresh.length;
  for (const r of fresh) if (r.ts >= cutoff) keep(r); // (depois do appendJsonl: o id já foi ao disco)
  return fresh.length;
}

/** Só para testes: esvazia a memória (o disco fica). */
export function resetSeries(): void {
  raw = [];
  rawSorted = true;
  buckets.clear();
  byBid.clear();
  detail.clear();
  seen.clear();
  ownCost.clear();
  stats.total = 0;
  rawCut = 0;
  dirty = true;
}

let priceCache: { table: PriceTable; at: number } | null = null;
export function prices(): PriceTable {
  if (!priceCache || Date.now() - priceCache.at > 30_000) {
    priceCache = { table: readJson<PriceTable>(P.prices, { version: "?", source: "", models: [] }), at: Date.now() };
  }
  return priceCache.table;
}

export function priceFor(model: string) {
  return prices().models.find((m) => model.startsWith(m.match)) ?? null;
}
