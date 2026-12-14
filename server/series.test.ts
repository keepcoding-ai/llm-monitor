import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lm-series-"));
process.env.LLM_MONITOR_STATE = dir; // antes de importar o store (os caminhos nascem no import)
const { addRecords, loadSeries, hotRecords, resetSeries, seen, stats, trimSeries, ownCostBetween, RETENTION_MS, RAW_MS, hashId } = await import("./series.ts");
type Rec = Parameters<typeof addRecords>[0][number];

const H = 3_600_000;
const rec = (id: string, ts: number, over: Partial<Rec> = {}): Rec => ({ id, ts, source: "claude-code", account: "a", model: "m", project: "p", session: "s", side: false, platform: false, input: 1, output: 1, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, thinking: 0, webSearch: 0, cost: 0.1, priceTable: "t", ...over });

test("série: dedupe por id, janela quente em memória e tudo no disco", async () => {
  const now = Date.now();
  const old = now - RETENTION_MS - 86_400_000;
  assert.equal(addRecords([rec("a", now), rec("a", now), rec("b", now - 1000), rec("velho", old)]), 3);
  assert.equal(addRecords([rec("a", now)]), 0); // já visto
  assert.equal(hotRecords().length, 2); // o antigo não fica em memória
  assert.equal(stats.total, 3);
  assert.equal(readFileSync(join(dir, "collector", "series.jsonl"), "utf8").trim().split("\n").length, 3);
  assert.ok(hotRecords().every((r) => r.id === ""));

  // reinício: relê em fluxo, mantém a janela quente, total completo e dedupe
  resetSeries();
  await loadSeries();
  assert.deepEqual(hotRecords().map((r) => r.ts), [now - 1000, now]);
  assert.equal(stats.total, 3);
  assert.equal(seen.size, 2);
  assert.equal(addRecords([rec("b", now - 1000)]), 0);

  // trim: o que envelhece sai da memória (resumido e depois solto)
  trimSeries(now + RETENTION_MS + 5 * H);
  assert.equal(hotRecords().length, 0);
  assert.equal(seen.size, 0);
});

test("série: fora da faixa crua vira agregado horário que preserva somas, contagem e primeira/última resposta", () => {
  const now = Date.now();
  resetSeries();
  const h0 = Math.floor((now - 2 * 86_400_000) / H) * H; // hora cheia de 2 dias atrás
  addRecords([
    rec("n1", now, { session: "viva" }),
    rec("v1", h0 + 60_000, { session: "x", cost: 0.25, input: 10 }),
    rec("v2", h0 + 120_000, { session: "y", cost: null, input: 5 }),
    rec("v3", h0 + 30 * 60_000, { session: "z", cost: 1, input: 1 }),
    rec("p1", h0 + 40 * 60_000, { session: "plat", platform: true }),
    rec("o1", h0 + H + 1, { model: "outro" }),
  ]);
  trimSeries(now);
  const rs = hotRecords();
  assert.equal(rs.length, 4); // 3 agregados (m, plataforma, outra hora) + 1 cru
  const [b, p, o, n] = rs;
  assert.equal(b.n, 3);
  assert.equal(b.ts, h0 + 60_000);
  assert.equal(b.tsMax, h0 + 30 * 60_000);
  assert.equal(b.input, 16);
  assert.ok(Math.abs((b.cost ?? 0) - 1.25) < 1e-12);
  assert.equal(b.session, ""); // sessão só é lida nas respostas recentes
  assert.equal(p.session, "plat"); // a da plataforma fica (o painel conta as chamadas de hoje)
  assert.equal(o.model, "outro");
  assert.equal(n.session, "viva");
  assert.ok(n.ts - b.ts > RAW_MS);
  // custo exato por resposta entre leituras (a < ts <= b), também dentro de um agregado
  assert.ok(Math.abs(ownCostBetween(h0, h0 + 2 * 60_000) - 0.25) < 1e-12);
  assert.ok(Math.abs(ownCostBetween(h0 + 60_000, h0 + 30 * 60_000) - 1) < 1e-12);
  assert.ok(Math.abs(ownCostBetween(h0, h0 + 30 * 60_000, h0 + 2 * 60_000) - 1) < 1e-12); // from
  // a plataforma não entra no custo próprio
  assert.ok(Math.abs(ownCostBetween(h0 + 35 * 60_000, h0 + 45 * 60_000)) < 1e-12);

  // resposta atrasada de uma hora já resumida entra no mesmo agregado
  addRecords([rec("v4", h0 + 59 * 60_000, { cost: 0.5 })]);
  const b2 = hotRecords()[0];
  assert.equal(b2.n, 4);
  assert.equal(b2.tsMax, h0 + 59 * 60_000);
});

test("hashId: estável e sem colisão em ids parecidos", () => {
  const hs = new Set(Array.from({ length: 50_000 }, (_, i) => hashId(`msg_01ABC${i.toString(36)}`)));
  assert.equal(hs.size, 50_000);
  assert.equal(hashId("x"), hashId("x"));
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
