import { getStore } from "@netlify/blobs"
import type { Config, Context } from "@netlify/functions"
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto"

type Leitora = {
  id: string; apelido: string; cor: string; valor: number; tipo: "pag" | "cap" | "pct"
  atualizado: number; foto?: string | null; salt: string; hash: string; admin?: boolean; terminou?: number | null
}
type Livro = { titulo: string; autor: string; paginas: number; capitulos: number; editora?: string; ano?: number; capa?: string }
type Estado = { livro: Livro | null; leitoras: Leitora[]; estante: { titulo: string; autor: string; fim: number; primeira: string; podio?: string[] }[] }

const CORES = ["#ff5d73", "#7b5cff", "#13a89e", "#f08a24", "#2f80ed", "#c2409b", "#5a8f29", "#d14b2f"]
const INICIAL: Estado = {
  livro: {
    titulo: "Os delírios de Natal de Becky Bloom", autor: "Sophie Kinsella", paginas: 480, capitulos: 0,
    editora: "Record", ano: 2019,
    capa: "https://cdn.shopify.com/s/files/1/0722/9197/5420/files/83f18d292185d89a4ac80bf9c13030ab_60e2f89e-1eda-45fe-b3fa-214d067d0629.jpg?v=1784776858",
  },
  leitoras: [], estante: [],
}

const dados = () => getStore({ name: "corrida", consistency: "strong" })
const fotos = () => getStore({ name: "fotos", consistency: "strong" })

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })
const erro = (msg: string, status = 400) => json({ erro: msg }, status)

const hashPin = (pin: string, salt: string) => scryptSync(pin, salt, 32).toString("hex")
const pinOk = (l: Leitora, pin: unknown) => {
  if (typeof pin !== "string" || !/^\d{4,6}$/.test(pin)) return false
  const a = Buffer.from(hashPin(pin, l.salt), "hex"), b = Buffer.from(l.hash, "hex")
  return a.length === b.length && timingSafeEqual(a, b)
}
const novoPin = (pin: string) => { const salt = randomBytes(16).toString("hex"); return { salt, hash: hashPin(pin, salt) } }
const texto = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "")
const inteiro = (v: unknown, max: number) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : 0 }
const publico = (e: Estado) => ({
  livro: e.livro, estante: e.estante,
  leitoras: e.leitoras.map(({ salt, hash, ...l }) => l),
})

async function ler(): Promise<{ estado: Estado; etag?: string }> {
  const r = await dados().getWithMetadata("estado", { type: "json" })
  if (r === null) return { estado: structuredClone(INICIAL) }
  const estado = r.data as Estado
  // Completa o livro inicial salvo antes de a capa e a editora existirem.
  const L = estado.livro, I = INICIAL.livro!
  if (L && L.titulo === I.titulo && (!L.capa || L.capa === "https://cdn.shopify.com/s/files/1/0722/9197/5420/files/83f18d292185d89a4ac80bf9c13030ab.jpg?v=1778320400")) {
    L.capa = I.capa; L.editora = L.editora || I.editora; L.ano = L.ano || I.ano
    if (!L.paginas) L.paginas = I.paginas
  }
  return { estado, etag: r.etag }
}

// Aplica uma mudança com proteção contra escritas simultâneas (até 4 tentativas).
async function mudar(fn: (e: Estado) => Response | null): Promise<Response> {
  for (let i = 0; i < 4; i++) {
    const { estado, etag } = await ler()
    const falha = fn(estado)
    if (falha) return falha
    const opts = etag ? { onlyIfMatch: etag } : { onlyIfNew: true }
    const { modified } = await dados().setJSON("estado", estado, opts)
    if (modified) return json(publico(estado))
    await new Promise((r) => setTimeout(r, 80 + Math.random() * 200))
  }
  return erro("Muita gente salvando ao mesmo tempo. Tente de novo.", 409)
}

const pctDe = (l: Leitora, livro: Livro | null) =>
  l.tipo === "pct" ? l.valor : (livro?.paginas ? (l.valor / livro.paginas) * 100 : 0)

const quem = (e: Estado, id: unknown, pin: unknown) => {
  const l = e.leitoras.find((x) => x.id === id)
  return l && pinOk(l, pin) ? l : null
}

export default async (req: Request, context: Context) => {
  const rota = new URL(req.url).pathname.replace(/^\/api\/?/, "")

  if (req.method === "GET" && rota === "estado") return json(publico((await ler()).estado))

  if (req.method === "GET" && rota.startsWith("foto/")) {
    const chave = rota.slice(5)
    if (!/^[a-f0-9]{32}$/.test(chave)) return erro("Foto inválida", 404)
    const r = await fotos().getWithMetadata(chave, { type: "arrayBuffer" })
    if (r === null) return erro("Foto não encontrada", 404)
    return new Response(r.data as ArrayBuffer, {
      headers: { "content-type": String(r.metadata?.tipo || "image/jpeg"), "cache-control": "public, max-age=31536000, immutable" },
    })
  }

  if (req.method !== "POST") return erro("Rota não encontrada", 404)

  if (rota === "foto") {
    const form = await req.formData().catch(() => null)
    if (!form) return erro("Envio inválido")
    const arq = form.get("arquivo")
    if (!(arq instanceof File)) return erro("Escolha uma imagem")
    if (!["image/jpeg", "image/png", "image/webp"].includes(arq.type)) return erro("Use JPG, PNG ou WEBP")
    if (arq.size > 1_500_000) return erro("Imagem grande demais")
    const { estado } = await ler()
    if (!quem(estado, form.get("id"), form.get("pin"))) return erro("Nome ou PIN incorretos", 401)
    const chave = randomBytes(16).toString("hex")
    await fotos().set(chave, await arq.arrayBuffer(), { metadata: { tipo: arq.type } })
    let antiga: string | null | undefined
    const resp = await mudar((e) => {
      const l = quem(e, form.get("id"), form.get("pin"))
      if (!l) return erro("Nome ou PIN incorretos", 401)
      antiga = l.foto; l.foto = chave; return null
    })
    if (resp.ok && antiga) await fotos().delete(antiga).catch(() => {})
    return resp
  }

  const b = (await req.json().catch(() => null)) as Record<string, any> | null
  if (!b) return erro("Envio inválido")

  if (rota === "entrar") {
    const apelido = texto(b.apelido, 24), pin = String(b.pin ?? "")
    if (!apelido) return erro("Escreva um apelido")
    if (!/^\d{4,6}$/.test(pin)) return erro("O PIN precisa ter de 4 a 6 números")
    const id = randomBytes(8).toString("hex")
    const resp = await mudar((e) => {
      if (e.leitoras.length >= 60) return erro("A corrida está cheia")
      if (e.leitoras.some((l) => l.apelido.toLowerCase() === apelido.toLowerCase())) return erro("Já tem alguém com esse apelido")
      const usadas = new Set(e.leitoras.map((l) => l.cor))
      const cor = CORES.find((c) => !usadas.has(c)) || CORES[e.leitoras.length % CORES.length]
      const tipo = e.livro?.paginas ? "pag" : "pct"
      e.leitoras.push({ id, apelido, cor, valor: 0, tipo, atualizado: Date.now(), foto: null, ...novoPin(pin), admin: e.leitoras.length === 0 })
      return null
    })
    if (!resp.ok) return resp
    const corpo = await resp.json()
    return json({ ...corpo, eu: id })
  }

  if (rota === "login") {
    const { estado } = await ler()
    const l = quem(estado, b.id, b.pin)
    return l ? json({ ok: true }) : erro("Nome ou PIN incorretos", 401)
  }

  return mudar((e) => {
    const eu = quem(e, b.id, b.pin)
    if (!eu) return erro("Nome ou PIN incorretos", 401)
    switch (rota) {
      case "progresso": {
        const tipo = b.tipo === "pct" ? "pct" : "pag"
        eu.tipo = tipo; eu.valor = inteiro(b.valor, tipo === "pct" ? 100 : 100000); eu.atualizado = Date.now()
        // Guarda a hora em que terminou, que decide a ordem do pódio.
        if (pctDe(eu, e.livro) >= 100) { if (!eu.terminou) eu.terminou = Date.now() } else eu.terminou = null
        return null
      }
      case "semfoto": eu.foto = null; return null
      case "perfil": {
        const apelido = texto(b.apelido, 24)
        if (!apelido) return erro("Escreva um apelido")
        if (e.leitoras.some((l) => l.id !== eu.id && l.apelido.toLowerCase() === apelido.toLowerCase())) return erro("Já tem alguém com esse apelido")
        eu.apelido = apelido
        if (b.novoPin) {
          const pin = String(b.novoPin)
          if (!/^\d{4,6}$/.test(pin)) return erro("O PIN precisa ter de 4 a 6 números")
          Object.assign(eu, novoPin(pin))
        }
        return null
      }
      case "livro": {
        const titulo = texto(b.titulo, 120)
        if (!titulo) return erro("Escreva o título")
        const capa = texto(b.capa, 500)
        e.livro = {
          titulo, autor: texto(b.autor, 80), paginas: inteiro(b.paginas, 10000), capitulos: 0,
          editora: texto(b.editora, 60), ano: inteiro(b.ano, 2100) || undefined,
          capa: /^https:\/\/[^\s"'<>]+$/.test(capa) ? capa : "",
        }
        return null
      }
      case "trocar": {
        if (!e.livro) return erro("Não há livro para guardar")
        const podio = e.leitoras.filter((l) => pctDe(l, e.livro) >= 100)
          .sort((a, c) => (a.terminou || a.atualizado) - (c.terminou || c.atualizado)).slice(0, 3).map((l) => l.apelido)
        e.estante.unshift({ titulo: e.livro.titulo, autor: e.livro.autor, fim: Date.now(), primeira: podio[0] || "", podio })
        e.estante = e.estante.slice(0, 60)
        e.leitoras.forEach((l) => { l.valor = 0; l.terminou = null; l.atualizado = Date.now() })
        e.livro = null
        return null
      }
      case "remover": {
        if (b.alvo !== eu.id && !eu.admin) return erro("Só a organizadora pode tirar outra pessoa", 403)
        e.leitoras = e.leitoras.filter((l) => l.id !== b.alvo)
        if (!e.leitoras.some((l) => l.admin) && e.leitoras[0]) e.leitoras[0].admin = true
        return null
      }
      case "resetpin": {
        if (!eu.admin) return erro("Só a organizadora pode trocar o PIN de outra pessoa", 403)
        const alvo = e.leitoras.find((l) => l.id === b.alvo)
        const pin = String(b.novoPin ?? "")
        if (!alvo) return erro("Leitora não encontrada", 404)
        if (!/^\d{4,6}$/.test(pin)) return erro("O PIN precisa ter de 4 a 6 números")
        Object.assign(alvo, novoPin(pin)); return null
      }
      default: return erro("Rota não encontrada", 404)
    }
  })
}

export const config: Config = {
  path: "/api/*",
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] },
}
