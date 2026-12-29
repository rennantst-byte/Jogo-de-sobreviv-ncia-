/* ============================================================================
   Refúgio Z: servidor do modo online (Cloudflare Workers)

   O jogo é a página em /public. As chamadas do modo online chegam em /api.
   Um objeto só, o "mundo", guarda todos os jogadores num banco SQLite e
   resolve uma chamada por vez, então duas pessoas nunca compram a mesma peça.
   Honras, trocas, moeda e proteção são decididas aqui, nunca pelo navegador.
   Quem está no jogo fica ligado por um canal ao vivo (/api/ao-vivo) e recebe
   recados e avisos na hora; quem está fora recebe na barra do celular.
   ============================================================================ */
import { DurableObject } from 'cloudflare:workers';

const HORA = 3600e3, DIA = 24 * HORA, MUITO = 1e7, TAM = 420000, CAMPN = 30; // CAMPN: a campanha vale para quem tem mais gente do que isso
/* conferência do código do dono. O código em si fica só com o dono do jogo */
const DONO = '24d7df92333a387fdebcf4cb3b20cbf2cc12f1faf1feb81b37313fc855884a86';

const TABELAS = [
  `create table if not exists jog(
     id integer primary key autoincrement, pub text not null unique, tk text not null unique, nome text not null, nomel text not null unique, abr text not null,
     hon integer not null default 100, vit integer not null default 0, der integer not null default 0, dvit integer not null default 0, dder integer not null default 0,
     fic integer not null default 0, pop integer not null default 0, forca integer not null default 0, rel integer not null default 0,
     adm integer not null default 0, ban integer not null default 0, prot integer not null default 0, un integer, tem integer not null default 0,
     est text not null default '{}', own text not null default '[]', snap_em integer, visto integer not null, criado integer not null)`,
  `create index if not exists jog_hon on jog(hon desc)`,
  `create index if not exists jog_fic on jog(fic desc)`,
  `create index if not exists jog_un on jog(un)`,
  `create table if not exists base(jog integer primary key, snap text not null)`,
  `create table if not exists loja(id integer primary key autoincrement, jog integer not null, t text not null, k text not null, n integer not null, p integer not null, criado integer not null)`,
  `create index if not exists loja_jog on loja(jog)`,
  `create table if not exists msg(id integer primary key autoincrement, jog integer not null, t text not null, d text not null default '{}', a text, lida integer not null default 0, rec integer not null default 0, em integer not null)`,
  `create index if not exists msg_jog on msg(jog,id desc)`,
  `create table if not exists luta(id integer primary key autoincrement, atk integer not null, def integer not null, em integer not null, fim integer, r text, saque text not null default '{}', ha integer, hd integer, da integer, dd integer)`,
  `create index if not exists luta_atk on luta(atk,em desc)`,
  `create index if not exists luta_def on luta(def,em desc)`,
  `create table if not exists un(id integer primary key autoincrement, nome text not null, nomel text not null unique, sig text not null unique, emb integer not null default 0, cor integer not null default 0, aberta integer not null default 1, lider integer not null, criado integer not null)`,
  `create table if not exists un_ped(un integer not null, jog integer not null, em integer not null, primary key(un,jog))`,
  `create table if not exists un_mur(id integer primary key autoincrement, un integer not null, jog integer not null, t text not null, d text not null default '{}', em integer not null)`,
  `create index if not exists un_mur_un on un_mur(un,id desc)`,
  `create table if not exists vit(id integer primary key autoincrement, t text not null, k text not null, p integer not null, novo integer not null default 0, ativo integer not null default 1, ate integer, criado integer not null, fic integer not null default 0)`,
  `create table if not exists pac(id integer primary key autoincrement, n integer not null, preco text not null, link text, ativo integer not null default 1)`,
  `create table if not exists cod(cod text primary key, n integer not null, usos integer not null default 1, usados integer not null default 0, por integer, criado integer not null)`,
  `create table if not exists cod_uso(cod text not null, jog integer not null, em integer not null, primary key(cod,jog))`,
  /* o jogo salvo de cada pessoa, com a cópia do dia anterior; os outros celulares da mesma pessoa; o código para continuar em outro celular */
  `create table if not exists cofre(dono text primary key, s text not null, rv integer not null, em integer not null, ap text not null, ts integer not null default 0, g text not null default '', n integer not null default 0, c integer not null default 0, ant text, ant_em integer, ant_n integer, ant_c integer)`,
  `create table if not exists chave(h text primary key, dono text not null, em integer not null)`,
  `create table if not exists resgate(cod text primary key, dono text not null unique, em integer not null)`,
  /* conversa da união, até onde cada um leu, propostas de troca, celulares que recebem avisos e as chaves do servidor */
  `create table if not exists papo(id integer primary key autoincrement, un integer not null, jog integer not null, t text not null default 'm', tx text not null default '', em integer not null)`,
  `create index if not exists papo_un on papo(un,id desc)`,
  `create table if not exists lido(jog integer primary key, papo integer not null default 0)`,
  `create table if not exists troca(id integer primary key autoincrement, de integer not null, para integer not null, dk text not null, dn integer not null, qk text not null, qn integer not null, st integer not null default 0, em integer not null)`,
  `create index if not exists troca_de on troca(de,st)`,
  `create index if not exists troca_para on troca(para,st)`,
  `create table if not exists push(ep text primary key, jog integer not null, p text not null, a text not null, em integer not null, toque integer not null default 0)`,
  `create index if not exists push_jog on push(jog)`,
  /* avisos marcados para uma hora certa: quem saiu do jogo com gente explorando fica sabendo quando alguém estiver em perigo */
  `create table if not exists agenda(id integer primary key autoincrement, dono text not null, quando integer not null, b text not null, ep text not null, p text not null, a text not null, site text not null)`,
  `create index if not exists agenda_quando on agenda(quando)`,
  `create index if not exists agenda_dono on agenda(dono)`,
  `create index if not exists agenda_ep on agenda(ep)`,
  `create table if not exists cfg(k text primary key, v text not null)`,
  `create table if not exists lanc(id integer primary key autoincrement, jog integer not null, n integer not null, mot text not null, ref text, em integer not null)`,
];

/* ---------------------------------------------------------------- ajudantes */
const er = e => ({ ok: false, e });
class Pare extends Error { constructor(e) { super(e); this.e = e; } }
/* número inteiro que veio do jogo; vazio vira o padrão e lixo interrompe a chamada */
const int = (v, padrao) => {
  if (v == null || v === '') { if (padrao !== undefined) return padrao; throw new Pare('dados'); }
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d{1,15}$/.test(v) ? +v : NaN;
  if (!Number.isSafeInteger(n)) throw new Pare('dados');
  return n;
};
const lim = (v, a, b) => Math.min(b, Math.max(a, v));
const txt = v => typeof v === 'string' ? v : '';
const chave = k => typeof k === 'string' && /^[a-z0-9_]{1,40}$/.test(k);
const obj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ler = (t, p) => { try { return JSON.parse(t); } catch (e) { return p; } };
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const LETRAS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const sorteia = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => LETRAS[x % 32]).join('');

/* nomes: letras, números e espaço, sem palavrão */
const FEIO = /(caralh|porra|buceta|xoxota|piroca|cuzao|viad|fdp|filhodaput|putaqu|arromb|estupr|pedof|nazis|hitler|macaco|travec|admin|suporte|refugioz)/;
const TROCA = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b' };
function nomeOk(t, max) {
  const s = txt(t).replace(/\s+/g, ' ').trim();
  if (s.length < 3 || s.length > max || !/^[0-9A-Za-zÀ-ÖØ-öø-ÿ ._'-]+$/.test(s)) return null;
  const l = s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[ ._'-]/g, '').replace(/[0134578]/g, c => TROCA[c]);
  return FEIO.test(l) ? null : s;
}

/* recado livre: sem link, sem palavrão pesado, até 200 letras */
const PALAVRAO = /^(caralh|porras?$|bucet|xoxot|piroc|cuza|viad(o|os|a|as|inho|inhos)$|fdp$|putas?$|putos?$|arrombad|estupr|pedof|nazis|foder|fodas|merdas?$)/;
const LINK = /(https?:\/\/|www\.)\S+|\b[\w-]+\.(com|net|org|br|gg|ly|xyz|tk)\b\S*|\b[\w-]+\.[a-z]{2,8}\/\S*/gi;
function limpa(t) {
  return txt(t).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).replace(LINK, '[link]')
    .replace(/[0-9A-Za-zÀ-ÖØ-öø-ÿ]+/g, w => PALAVRAO.test(w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[0134578]/g, c => TROCA[c])) ? w[0] + '***' : w);
}

/* ---------------------------------------------------------------- avisos na barra do celular (Web Push) */
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const deB64 = t => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const junta = (...l) => { const o = new Uint8Array(l.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of l) { o.set(x, i); i += x.length; } return o; };
const bytes = t => new TextEncoder().encode(t);
/* só os serviços de aviso dos navegadores conhecidos */
const CARTEIRO = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com)\//;
const cartaOk = (e, p, a) => e.length <= 700 && CARTEIRO.test(e) && /^[\w-]{86,88}$/.test(txt(p)) && /^[\w-]{20,24}$/.test(txt(a));
const hkdf = async (sal, ikm, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: sal, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
/* fecha o aviso para que só o celular da pessoa consiga ler */
export async function fecha8291(texto, p256dh, auth) {
  const dele = deB64(p256dh), par = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']), meu = new Uint8Array(await crypto.subtle.exportKey('raw', par.publicKey));
  const seg = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('raw', dele, { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, par.privateKey, 256));
  const ikm = await hkdf(deB64(auth), seg, junta(bytes('WebPush: info\0'), dele, meu), 32), sal = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(sal, ikm, bytes('Content-Encoding: aes128gcm\0'), 16), non = await hkdf(sal, ikm, bytes('Content-Encoding: nonce\0'), 12);
  const c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: non }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']), junta(bytes(texto), new Uint8Array([2]))));
  return junta(sal, new Uint8Array([0, 0, 16, 0, 65]), meu, c);
}
/* o que cada mensagem diz na barra do celular */
const AVISO = {
  ataque: d => { const c = d.cai && d.cai.length ? ' Tem gente caída esperando a maca.' : ''; return d.r === 'ganhou' ? ['Sua base foi atacada!', d.de.nome + ' venceu e levou itens.' + c] : d.r === 'fuga' ? ['Sua base foi atacada!', d.de.nome + ' atacou e fugiu.' + c] : ['Sua base resistiu!', d.de.nome + ' atacou e não conseguiu.' + c]; },
  venda: d => ['Venda na sua loja', d.de.nome + ' comprou de você. Venha receber as fichas.'], compra: d => ['Sua loja comprou', d.de.nome + ' vendeu o que você queria.'],
  presente: d => ['Chegou um presente', d.de.nome + ' mandou itens para você.'], pedido: d => ['Pedido para entrar', d.de.nome + ' quer entrar na sua união.'],
  aceito: d => ['Você entrou na união', 'Agora você faz parte da ' + d.un + '.'], troca: d => ['Proposta de troca', d.de.nome + ' quer trocar com você.'],
  trocou: d => ['Troca feita', d.de.nome + ' aceitou a sua troca.'], trocano: d => [d.v ? 'Troca sem resposta' : 'Troca recusada', 'O que você ofereceu voltou.'], reliquia: d => ['Relíquias', 'Você recebeu ' + d.n + ' relíquias.'],
};

/* ================================================================ o mundo */
export class Mundo extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ritmo = new Map();   // chamadas por minuto de cada jogador
    this.novas = new Map();   // contas e jogos novos por endereço no dia
    this.guarda = new Map();  // rankings guardados por alguns segundos
    this.fala = new Map();    // recados por pessoa
    this.selo = new Map();    // carimbo de cada serviço de aviso, vale algumas horas
    this.fila = [];           // o que avisar depois que a chamada termina
    ctx.blockConcurrencyWhile(async () => {
      for (const q of TABELAS) this.sql.exec(q);
      /* os recados antigos da união entram na conversa */
      if (!this.one("select 1 as x from cfg where k='papo'")) ctx.storage.transactionSync(() => { this.all("insert into papo(un,jog,t,tx,em) select un,jog,case t when 'frase' then 'f' else 'e' end,coalesce(json_extract(d,'$.n'),''),em from un_mur where t in('frase','entrou') order by id"); this.all("insert into cfg(k,v) values('papo','1')"); });
    });
    ctx.blockConcurrencyWhile(async () => ctx.storage.transactionSync(() => {
      /* itens da loja que se compram com fichas do jogo em vez de relíquias */
      if (!this.all('pragma table_info(vit)').some(c => c.name === 'fic')) this.all('alter table vit add column fic integer not null default 0');
      if (!this.one("select 1 as x from cfg where k='elite'")) { if (!this.one("select 1 as x from vit where t='pers' and k='elite'")) this.all("insert into vit(t,k,p,novo,fic,criado) values('pers','elite',250,1,1,?)", Date.now()); this.all("insert into cfg(k,v) values('elite','1')"); }
      /* o soldado de elite deixou de ser visual e virou roupa do inventário: quem comprou o visual recebe as duas peças em Mensagens */
      if (!this.one("select 1 as x from cfg where k='elite2'")) {
        this.all("update vit set t='roupa',p=case p when 250 then 150 else p end where t='pers' and k='elite'");
        for (const j of this.all("select id,own from jog where own like '%pers:elite%'")) {
          this.all('update jog set own=? where id=?', JSON.stringify(ler(j.own, []).filter(k => k !== 'pers:elite')), j.id);
          this.all("insert into msg(jog,t,d,a,em) values(?,'roupa','{}',?,?)", j.id, JSON.stringify({ k_elite_m: 1, k_elite_f: 1 }), Date.now());
        }
        this.all("insert into cfg(k,v) values('elite2','1')");
      }
    }));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0] || null; }
  jog(id) { return this.one('select * from jog where id=?', id); }
  porPub(id) { return typeof id === 'string' ? this.one('select * from jog where pub=? and ban=0', id) : null; }

  /* cada chamada acontece inteira ou não acontece; os avisos só saem depois que ela deu certo */
  async porta(p, h, ip, site) {
    if (p.f === 'push_chave') await this.chaves();
    this.fila = []; let r;
    try { r = this.ctx.storage.transactionSync(() => this.faz(p, h, ip, Date.now(), site)); }
    catch (e) { this.fila = []; if (e instanceof Pare) return er(e.e); console.error(p && p.f, e && (e.stack || e)); return er('dados'); }
    const q = this.fila; this.fila = []; for (const x of q) this.espalha(x, site);
    if (p.f === 'agenda' && r.ok) await this.marca();
    return r;
  }

  /* ---------------------------------------------------------------- canal ao vivo */
  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Aqui só entra o jogo.', { status: 426 });
    const t = Date.now(), l = this.ctx.getWebSockets(); if (l.length > 8000) return new Response('Cheio', { status: 503 });
    /* quem abriu o canal e não disse quem é em meio minuto sai */
    for (const w of l) { const q = w.deserializeAttachment(); if (!q || !q.j && t - q.em > 30000) try { w.close(1008, 'conta'); } catch (e) { /* já fechou */ } }
    const [a, b] = Object.values(new WebSocketPair()); this.ctx.acceptWebSocket(b); b.serializeAttachment({ em: t }); return new Response(null, { status: 101, webSocket: a });
  }
  async webSocketMessage(ws, m) {
    if (typeof m !== 'string' || m.length > 300) return ws.close(1008, 'dados'); const o = ler(m, null), a = ws.deserializeAttachment(); if (!obj(o)) return ws.close(1008, 'dados');
    /* já entrou: só avisa até onde leu a conversa */
    if (a && a.j) { if (Number.isSafeInteger(o.li) && o.li > 0) this.leu(a.j, o.li); return; }
    if (typeof o.tk !== 'string' || o.tk.length < 32 || o.tk.length > 128) return ws.close(1008, 'conta');
    const h0 = await sha(o.tk), dv = this.one('select dono from chave where h=?', h0), j = this.one('select id,ban from jog where tk=?', dv ? dv.dono : h0); if (!j || j.ban) return ws.close(1008, 'conta');
    ws.serializeAttachment({ j: j.id }); for (const w of this.ligados(j.id).filter(w => w !== ws).slice(4)) w.close(1000, 'outro');
    this.all('update jog set visto=? where id=?', Date.now(), j.id); ws.send('{"t":"oi"}');
  }
  webSocketClose(ws) { const a = ws.deserializeAttachment(); if (a && a.j) this.all('update jog set visto=? where id=?', Date.now(), a.j); try { ws.close(); } catch (e) { /* já fechou */ } }
  webSocketError(ws) { try { ws.close(); } catch (e) { /* já fechou */ } }
  ligados(id) { return this.ctx.getWebSockets().filter(w => { const a = w.deserializeAttachment(); return a && a.j === id && w.readyState === 1; }); }
  leu(j, i) { this.all('insert into lido(jog,papo) values(?,?) on conflict(jog) do update set papo=max(papo,excluded.papo)', j, i); }
  /* v: o que o jogo aberto recebe; b: [título, texto, grupo, tela] para a barra do celular de quem está fora */
  espalha(x, site) {
    const l = this.ligados(x.j); for (const w of l) try { w.send(JSON.stringify(x.v)); } catch (e) { /* caiu */ }
    if (l.length || !x.b) return;
    this.ctx.waitUntil(this.empurra(x.j, x.b, site).catch(e => console.error('aviso', e && (e.stack || e))));
  }
  async chaves() {
    if (this.vk) return this.vk; let c = this.one("select v from cfg where k='vapid'");
    if (!c) { const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']); this.all("insert into cfg(k,v) values('vapid',?) on conflict(k) do nothing", JSON.stringify({ pub: b64(await crypto.subtle.exportKey('raw', k.publicKey)), prv: await crypto.subtle.exportKey('jwk', k.privateKey) })); c = this.one("select v from cfg where k='vapid'"); }
    const v = ler(c.v, {}); return this.vk = { pub: v.pub, key: await crypto.subtle.importKey('jwk', v.prv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
  }
  async empurra(j, b, site) {
    /* os dois celulares mais novos da pessoa; conversa animada não enche a barra: um aviso a cada 45 segundos */
    const t = Date.now(), l = this.all('select * from push where jog=? order by em desc limit 2', j).filter(s => b[2] !== 'papo' || t - s.toque > 45000); if (!l.length) return;
    if (b[2] === 'papo') for (const s of l) this.all('update push set toque=? where ep=?', t, s.ep);
    for (const s of l) { const r = await this.posta(s, b, site); if (r === 404 || r === 410) this.all('delete from push where ep=?', s.ep); }
  }
  /* fecha, assina e entrega um aviso num celular; devolve a resposta do carteiro */
  async posta(s, b, site) {
    const t = Date.now(), k = await this.chaves(), corpo = JSON.stringify({ t: b[0], b: b[1], g: b[2], u: b[3] });
    const aud = new URL(s.ep).origin; let q = this.selo.get(aud);
    if (!q || q[1] < t) { const c = b64(bytes('{"typ":"JWT","alg":"ES256"}')) + '.' + b64(bytes(JSON.stringify({ aud, exp: Math.floor(t / 1000) + 12 * 3600, sub: site }))); q = [c + '.' + b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.key, bytes(c))), t + 9 * 36e5]; this.selo.set(aud, q); }
    const r = await this.carteiro(s.ep, { method: 'POST', headers: { ttl: b[2] === 'exp' ? '3600' : '86400', urgency: b[2] === 'papo' ? 'normal' : 'high', topic: b[2], 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', authorization: `vapid t=${q[0]}, k=${k.pub}` }, body: await fecha8291(corpo, s.p, s.a) });
    if (r.status >= 400 && r.status !== 404 && r.status !== 410) console.error('aviso recusado', r.status); return r.status;
  }
  carteiro(u, o) { return fetch(u, o); }
  /* cada saída do jogo troca a lista inteira daquele celular; voltar para o jogo manda a lista vazia */
  agenda(p, h, t, site) {
    this.all('delete from agenda where dono=?', h); const l = Array.isArray(p.it) ? p.it.slice(0, 6) : []; if (!l.length) return { ok: true, n: 0 };
    const e = txt(p.ep); if (!cartaOk(e, p.p, p.a)) return er('dados'); let n = 0;
    /* um celular tem uma lista só, mesmo trocando de conta; e a agenda toda tem um tamanho máximo */
    this.all('delete from agenda where ep=?', e); if (this.one('select count(*) as n from agenda').n > 20000) return er('calma');
    for (const x of l) {
      if (!obj(x) || !Array.isArray(x.b)) continue; const q = int(x.t, 0), a = limpa(x.b[0]).slice(0, 80), b = limpa(x.b[1]).slice(0, 160); if (!a || !b || q < t - 60000 || q > t + 26 * HORA) continue;
      this.all('insert into agenda(dono,quando,b,ep,p,a,site) values(?,?,?,?,?,?,?)', h, q, JSON.stringify([a, b, 'exp', 'exp']), e, p.p, p.a, txt(site)); n++;
    }
    return { ok: true, n };
  }
  /* o despertador toca na hora do próximo aviso marcado */
  async marca() { const q = this.one('select min(quando) as q from agenda').q; if (!q) { await this.ctx.storage.deleteAlarm(); return; } const a = Math.max(Date.now() + 500, q), c = await this.ctx.storage.getAlarm(); if (c !== a) await this.ctx.storage.setAlarm(a); }
  async alarm() {
    const t = Date.now(), l = this.all('select * from agenda where quando<=? order by quando limit 40', t + 3000); if (l.length) this.all(`delete from agenda where id in(${l.map(x => x.id).join(',')})`);
    /* aviso com mais de uma hora de atraso já não serve */
    for (const x of l) if (t - x.quando < HORA) try { await this.posta(x, ler(x.b, []), x.site); } catch (e) { console.error('agenda', e && (e.stack || e)); }
    await this.marca();
  }

  /* o que os outros podem ver de um jogador */
  cartao(j) {
    const u = j.un ? this.one('select id,nome,sig,emb,cor from un where id=?', j.un) : null;
    return { id: j.pub, nome: j.nome, abr: j.abr, hon: j.hon, pop: j.pop, forca: j.forca, vit: j.vit, der: j.der, prot: j.prot > Date.now() ? j.prot : 0, un: u, loja: !!this.one('select 1 as x from loja where jog=? limit 1', j.id) };
  }
  eu(j) {
    const l = j.un ? this.one('select id from un where id=? and lider=?', j.un, j.id) : null;
    return { ...this.cartao(j), rel: j.rel, adm: !!j.adm, fic: j.fic, own: ler(j.own, []), dvit: j.dvit, dder: j.dder,
      msgs: this.one('select count(*) as n from msg where jog=? and lida=0', j.id).n, lider: !!l, papo: this.novos(j), peds: l ? this.one('select count(*) as n from un_ped where un=?', l.id).n : 0 };
  }
  avisa(j, t, d, a) {
    this.all('insert into msg(jog,t,d,a,em) values(?,?,?,?,?)', j, t, JSON.stringify(d || {}), a ? JSON.stringify(a) : null, Date.now());
    this.all('delete from msg where id in(select id from msg where jog=? and (a is null or rec=1) order by id desc limit -1 offset 60)', j);
    const f = AVISO[t]; this.fila.push({ j, v: { t: 'msg', m: { t, d: d || {}, a: a || null }, n: this.one('select count(*) as n from msg where jog=? and lida=0', j).n }, b: f ? [...f(d || {}), t, t === 'pedido' ? 'ped' : t === 'aceito' ? 'un' : 'msg'] : null });
  }
  /* todo mundo da união fica sabendo na hora */
  roda(u, v, menos, b) { for (const g of this.all('select id from jog where un=? and ban=0', u)) this.fila.push({ j: g.id, v, b: g.id === menos ? null : b }); }
  diz(u, j, t, tx, em) {
    const i = this.one('insert into papo(un,jog,t,tx,em) values(?,?,?,?,?) returning id', u, j.id, t, tx, em).id; this.leu(j.id, i);
    this.all('delete from papo where id in(select id from papo where un=? order by id desc limit -1 offset 300)', u);
    const m = { i, t, tx, em, de: j.pub, nome: j.nome }, n = this.one('select nome from un where id=?', u).nome;
    this.roda(u, { t: 'papo', m }, j.id, t === 'e' ? null : [n, j.nome + ': ' + (t === 'f' ? 'mandou um recado' : t === 'p' ? 'pediu um item' : tx), 'papo', 'un']); return m;
  }
  novos(j) { return j.un ? this.one('select count(*) as n from papo where un=? and jog<>? and id>coalesce((select papo from lido where jog=?),0)', j.un, j.id, j.id).n : 0; }
  lojaDe(j) { const l = t => this.all('select id as i,k,n,p from loja where jog=? and t=? order by id', j, t); return { v: l('v'), c: l('c') }; }
  reliquias(j, q, m, r) {
    this.all('update jog set rel=rel+? where id=?', q, j);
    this.all('insert into lanc(jog,n,mot,ref,em) values(?,?,?,?,?)', j, q, m, r, Date.now());
  }

  /* fecha uma luta e acerta honras, saque e avisos */
  fecha(id, res, q, cai) {
    const t = Date.now(), l = this.one('select * from luta where id=?', id); if (!l || l.fim) return null;
    const a = this.jog(l.atk), d = this.jog(l.def), e = 1 / (1 + 10 ** ((d.hon - a.hon) / 400));
    let xa, xd, f = 0;
    if (res === 'ganhou') { xa = Math.max(6, Math.round(40 * (1 - e))); xd = -Math.min(d.hon, Math.max(3, Math.round(16 * (1 - e)))); f = 1; }
    else if (res === 'fuga') { xa = -Math.min(a.hon, Math.max(2, Math.round(13 * e))); xd = Math.max(2, Math.round(8 * e)); f = q > 0 ? .35 : 0; }
    else { xa = -Math.min(a.hon, Math.max(4, Math.round(26 * e))); xd = Math.max(3, Math.round(16 * e)); }
    const s = {}, tinha = ler(l.saque, {}); if (f > 0) for (const k in tinha) { const v = Math.floor(tinha[k] * f); if (v > 0) s[k] = v; }
    const est = ler(d.est, {}); for (const k in s) if (est[k]) est[k] = Math.max(0, est[k] - s[k]);
    const g = res === 'ganhou' ? 1 : 0;
    this.all('update luta set fim=?,r=?,saque=?,ha=?,hd=?,da=?,dd=? where id=?', t, res, JSON.stringify(s), a.hon, d.hon, xa, xd, id);
    this.all('update jog set hon=hon+?,vit=vit+?,der=der+? where id=?', xa, g, 1 - g, a.id);
    this.all('update jog set hon=max(0,hon+?),dvit=dvit+?,dder=dder+?,prot=?,est=? where id=?', xd, 1 - g, g, g ? Math.max(d.prot, t + 8 * HORA) : d.prot, JSON.stringify(est), d.id);
    this.avisa(d.id, 'ataque', { de: this.cartao(a), r: res, hon: xd, perda: s, ...(cai && cai.length ? { cai } : {}) }, null);
    return { ok: true, r: res, hon: xa, saque: s, total: a.hon + xa };
  }

  /* ranking guardado por 15 segundos, para muita gente poder olhar ao mesmo tempo */
  lista(k, f) { const t = Date.now(), g = this.guarda.get(k); if (g && t - g.t < 15000) return g.l; const l = f(); this.guarda.set(k, { t, l }); return l; }

  /* quantas vezes no intervalo; passou do limite, espera. No celular muita gente divide o mesmo endereço, então o teto por endereço é alto */
  passa(m, k, max, ms, t) {
    const g = m.get(k); if (g && t - g.t < ms) { if (g.n >= max) return false; g.n++; return true; }
    if (m.size > 5000) m.clear(); m.set(k, { t, n: 1 }); return true;
  }

  /* ---------------------------------------------------------------- jogo salvo */
  cofre(f, p, h, h0, ip, t) {
    const a = this.one('select rv,em,ap,ts,g,n,c,ant_em,ant_n,ant_c from cofre where dono=?', h);
    switch (f) {
      /* só o resumo: serve para saber qual jogo é o mais novo */
      case 'nuvem': return { ok: true, agora: t, rv: a ? a.rv : 0, em: a ? a.em : 0, ts: a ? a.ts : 0, meu: !!a && a.ap === h0, n: a ? a.n : 0, c: a ? a.c : 0, ant: a && a.ant_em ? { em: a.ant_em, n: a.ant_n, c: a.ant_c } : null };
      case 'guardar': {
        const s = txt(p.s), g = txt(p.g).slice(0, 24), ts = int(p.ts, 0), n = lim(int(p.n, 0), 0, 9999), c = lim(int(p.c, 0), 0, 9999); if (s.length > 300000 || !/^RZ[01]\.[0-9a-z]{1,8}\.[0-9a-z]{1,8}\.[\w!$]+$/.test(s)) return er('dados');
        if (!a) { if (ip && !this.passa(this.novas, 's' + ip, 400, DIA, t)) return er('calma'); this.all('insert into cofre(dono,s,rv,em,ap,ts,g,n,c) values(?,?,1,?,?,?,?,?,?)', h, s, t, h0, ts, g, n, c); return { ok: true, agora: t, rv: 1, em: t }; }
        /* outro celular salvou depois da última vez que este olhou: quem decide é a pessoa. Se foi este mesmo, a resposta só não chegou porque a página fechou */
        if (p.forca !== true && a.ap !== h0 && a.rv !== int(p.de, 0)) return { ok: false, e: 'novo', rv: a.rv, em: a.em, n: a.n, c: a.c };
        /* guarda a cópia anterior uma vez por dia, quando começa outro jogo ou quando a pessoa troca de propósito */
        if (p.forca === true || a.g !== g || !a.ant_em || t - a.ant_em > DIA) this.all('update cofre set ant=s,ant_em=em,ant_n=n,ant_c=c where dono=?', h);
        this.all('update cofre set s=?,rv=rv+1,em=?,ap=?,ts=?,g=?,n=?,c=? where dono=?', s, t, h0, ts, g, n, c, h); return { ok: true, agora: t, rv: a.rv + 1, em: t };
      }
      case 'pegar': {
        if (!a) return er('vazio'); if (p.ant === true) { const b = this.one('select ant as s,ant_em as em from cofre where dono=?', h); return b.s ? { ok: true, s: b.s, em: b.em, rv: a.rv } : er('vazio'); }
        return { ok: true, s: this.one('select s from cofre where dono=?', h).s, rv: a.rv, em: a.em };
      }
      /* código curto para continuar em outro celular; o anterior deixa de valer */
      case 'resgate': { if (!a) return er('vazio'); this.all('delete from resgate where dono=?', h); this.all('insert into resgate(cod,dono,em) values(?,?,?)', p.ch, h, t); return { ok: true, cod: p.cod }; }
      case 'trazer': {
        if (!this.passa(this.novas, 't' + ip, 200, HORA, t)) return er('calma');
        const r = this.one('select dono from resgate where cod=?', p.ch), b = r && this.one('select s,rv,em,n,c from cofre where dono=?', r.dono); if (!b) return er('codigo');
        if (p.usar === true) { this.all('delete from chave where h=?', h0); if (r.dono !== h0) this.all('insert into chave(h,dono,em) values(?,?,?)', h0, r.dono, t); return { ok: true, agora: t, rv: b.rv, em: b.em }; }
        return { ok: true, ...b, agora: t };
      }
    }
    return null;
  }

  faz(p, h0, ip, t, site) {
    const f = p.f, dv = this.one('select dono from chave where h=?', h0), h = dv ? dv.dono : h0;
    if (!this.passa(this.ritmo, h0, 180, 60000, t)) return er('calma');
    const cf = this.cofre(f, p, h, h0, ip, t); if (cf) return cf;
    /* avisos da exploração: valem também para quem ainda não tem conta no online */
    if (f === 'push_chave') return { ok: true, k: this.vk.pub };
    if (f === 'agenda') return this.agenda(p, h0, t, site);
    let j = this.one('select * from jog where tk=?', h);
    /* ---------------------------------------------------------- conta nova */
    if (!j) {
      if (f !== 'entrar') return er('conta');
      if (p.nome == null) return { ok: true, novo: true };
      const n = nomeOk(p.nome, 14), a = nomeOk(p.abr, 20); if (!n || !a) return er('nome');
      if (this.one('select 1 as x from jog where nomel=?', n.toLowerCase())) return er('nome_usado');
      if (ip && !this.passa(this.novas, ip, 150, DIA, t)) return er('calma');
      let pub; do pub = sorteia(8); while (this.one('select 1 as x from jog where pub=?', pub));
      this.all('insert into jog(pub,tk,nome,nomel,abr,prot,visto,criado) values(?,?,?,?,?,?,?,?)', pub, h, n, n.toLowerCase(), a, t + DIA, t, t);
      return { ok: true, eu: this.eu(this.one('select * from jog where tk=?', h)), agora: t, criou: true };
    }
    if (j.ban) return er('ban');
    if (t - j.visto > 120000) this.all('update jog set visto=? where id=?', t, j.id);
    const de = () => this.jog(j.id), euOk = x => ({ ok: true, eu: this.eu(de()), agora: t, ...x });
    /* luta abandonada conta como derrota */
    if (f === 'entrar' || f === 'atacar') { const l = this.all('select id from luta where atk=? and fim is null and em<?', j.id, t - 30 * 60000); for (const x of l) this.fecha(x.id, 'perdeu', 0); if (l.length) j = de(); }

    switch (f) {
      case 'entrar': {
        if (p.nome != null) {
          const n = nomeOk(p.nome, 14), a = nomeOk(p.abr, 20); if (!n || !a) return er('nome');
          if (this.one('select 1 as x from jog where nomel=? and id<>?', n.toLowerCase(), j.id)) return er('nome_usado');
          this.all('update jog set nome=?,nomel=?,abr=? where id=?', n, n.toLowerCase(), a, j.id);
        }
        /* proposta parada há três dias volta sozinha */
        this.volta(this.all('update troca set st=4 where de=? and st=0 and em<? returning *', j.id, t - 3 * DIA), 1);
        return euOk();
      }
      case 'base': {
        if (!obj(p.snap) || !obj(p.est)) return er('dados');
        const e = {}; for (const k of Object.keys(p.est).slice(0, 60)) { const v = p.est[k]; if (chave(k) && /^\d{1,7}$/.test(String(v))) e[k] = +v; }
        this.all('insert into base(jog,snap) values(?,?) on conflict(jog) do update set snap=excluded.snap', j.id, JSON.stringify(p.snap));
        this.all('update jog set tem=1,est=?,pop=?,forca=?,fic=?,snap_em=?,visto=? where id=?', JSON.stringify(e), lim(int(p.pop, 0), 0, 500), lim(int(p.forca, 0), 0, 1e6), lim(int(p.fic, 0), 0, MUITO), t, t, j.id);
        return { ok: true };
      }
      case 'procurar': case 'ver': {
        let o = null;
        if (f === 'ver') o = this.porPub(p.id);
        else {
          const v = JSON.stringify((Array.isArray(p.vistos) ? p.vistos : []).filter(x => typeof x === 'string').slice(-400)), mx = (this.one('select max(id) as m from jog') || {}).m || 1, r = 1 + Math.floor(Math.random() * mx);
          /* primeiro quem dá para atacar valendo; depois quem está protegido ou ainda é pequeno; por último quem é da mesma união, para treinar */
          const q = (w, ...a) => { for (const c of ['>=', '<']) { const o = this.one(`select * from jog where id${c}? and id<>? and ban=0 and tem=1 and pub not in(select value from json_each(?)) and ${w} order by id limit 1`, r, j.id, v, ...a); if (o) return o; } return null; };
          const un = j.un || 0; o = q('(un is null or un<>?) and prot<=? and pop>? and not exists(select 1 from luta where atk=? and def=jog.id and em>?)', un, t, CAMPN, j.id, t - 3 * HORA) || q('(un is null or un<>?)', un) || (un ? q('un=?', un) : null);
        }
        const b = o && this.one('select snap from base where jog=?', o.id);
        return b ? { ok: true, j: this.cartao(o), snap: ler(b.snap, null), agora: t } : { ok: true, fim: true, n: this.one('select count(*) as n from jog where tem=1 and ban=0 and id<>?', j.id).n };
      }
      case 'atacar': {
        const o = this.porPub(p.id); if (!o || o.id === j.id || !o.tem) return er('sumiu');
        if (o.prot > t) return er('protegido'); if (o.un && o.un === j.un) return er('aliado'); if (j.pop <= CAMPN) return er('poucos'); if (o.pop <= CAMPN) return er('pequena');
        if (this.one('select 1 as x from luta where atk=? and fim is null', j.id)) return er('ocupado');
        if (this.one('select 1 as x from luta where def=? and fim is null and em>?', o.id, t - 30 * 60000)) return er('ocupado');
        if (this.one('select 1 as x from luta where atk=? and def=? and em>?', j.id, o.id, t - 3 * HORA)) return er('recente');
        const s = {}, e = ler(o.est, {}); for (const [k] of Object.keys(e).filter(k => k !== 'ficha').map(k => [k, Math.random()]).sort((a, b) => a[1] - b[1]).slice(0, 7)) { const q = Math.min(40, Math.floor(e[k] * .12)); if (q > 0) s[k] = q; }
        const q = Math.min(40, Math.floor(o.fic * .05)); if (q > 0) s.ficha = q;
        const l = this.one('insert into luta(atk,def,saque,em) values(?,?,?,?) returning id', j.id, o.id, JSON.stringify(s), t);
        return { ok: true, luta: l.id, saque: s };
      }
      case 'fim': {
        const l = this.one('select * from luta where id=? and atk=? and fim is null', int(p.luta), j.id); if (!l) return er('luta');
        let r = p.r; if (r !== 'ganhou' && r !== 'perdeu' && r !== 'fuga') return er('dados');
        if (r === 'ganhou' && l.em > t - 12000) r = 'fuga';
        return this.fecha(l.id, r, int(p.q, 0), Array.isArray(p.cd) ? p.cd.filter(x => Number.isSafeInteger(x) && x > 0).slice(0, 30) : []);
      }

      /* ------------------------------------------------ loja do jogador */
      case 'loja': {
        if (p.id == null) return { ok: true, loja: this.lojaDe(j.id) };
        const o = this.porPub(p.id); return o ? { ok: true, j: this.cartao(o), loja: this.lojaDe(o.id) } : er('sumiu');
      }
      case 'loja_por': {
        const n = int(p.n), q = int(p.p); if (p.t !== 'v' && p.t !== 'c' || !chave(p.k) || p.k === 'ficha' || n < 1 || n > 9999 || q < 1 || q > 99999 || n * q > MUITO) return er('dados');
        if (this.one('select count(*) as n from loja where jog=? and t=?', j.id, p.t).n >= 10) return er('cheia');
        this.all('insert into loja(jog,t,k,n,p,criado) values(?,?,?,?,?,?)', j.id, p.t, p.k, n, q, t); return { ok: true, loja: this.lojaDe(j.id) };
      }
      case 'loja_tirar': {
        const l = this.one('delete from loja where id=? and jog=? returning *', int(p.i), j.id); if (!l) return er('sumiu');
        return { ok: true, volta: l.t === 'v' ? { [l.k]: l.n } : { ficha: l.n * l.p }, loja: this.lojaDe(j.id) };
      }
      case 'comprar': case 'vender': {
        const o = this.porPub(p.id), n = int(p.n); if (!o || o.id === j.id || n < 1) return er('sumiu');
        const l = this.one('select * from loja where id=? and jog=? and t=?', int(p.i), o.id, f === 'comprar' ? 'v' : 'c'); if (!l) return er('acabou');
        if (l.n < n) return er('menos'); if (l.p !== int(p.p, l.p)) return er('preco');
        if (l.n === n) this.all('delete from loja where id=?', l.id); else this.all('update loja set n=n-? where id=?', n, l.id);
        const d = { de: this.cartao(j), k: l.k, n, p: l.p }; let r;
        if (f === 'comprar') { this.avisa(o.id, 'venda', d, { ficha: n * l.p }); r = { [l.k]: n }; } else { this.avisa(o.id, 'compra', d, { [l.k]: n }); r = { ficha: n * l.p }; }
        return { ok: true, recebe: r, loja: this.lojaDe(o.id) };
      }

      /* ------------------------------------------------ conversa da união */
      case 'papo': {
        if (!j.un) return er('sumiu'); const d = int(p.de, 0), l = this.all('select p.id as i,p.t,p.tx,p.em,g.pub as de,g.nome from papo p join jog g on g.id=p.jog where p.un=? and p.id>? order by p.id desc limit 80', j.un, d).reverse();
        if (l.length) this.leu(j.id, l[l.length - 1].i); return { ok: true, l, agora: t };
      }
      case 'papo_diz': {
        if (!j.un) return er('sumiu'); if (!this.passa(this.fala, j.id, 12, 30000, t)) return er('calma');
        if (p.n != null) { const n = int(p.n); if (n < 0 || n > 40) return er('dados'); return { ok: true, m: this.diz(j.un, j, 'f', String(n), t) }; }
        const x = limpa(p.tx); return x ? { ok: true, m: this.diz(j.un, j, 'm', x, t) } : er('dados');
      }
      case 'papo_apaga': {
        const u = this.one('select id,lider from un where id=?', j.un || 0); if (!u) return er('sumiu');
        const m = this.one('delete from papo where id=? and un=? and (jog=? or ?=1) returning id', int(p.i), u.id, j.id, u.lider === j.id ? 1 : 0); if (!m) return er('sumiu'); this.roda(u.id, { t: 'papo_x', i: m.id }); return { ok: true };
      }

      /* ------------------------------------------------ troca direta entre membros: o que é oferecido fica guardado até a resposta */
      case 'troca_por': {
        const o = this.porPub(p.id), dn = int(p.dn), qn = int(p.qn); if (!o || o.id === j.id || !j.un || o.un !== j.un) return er('sumiu');
        if (!chave(p.dk) || !chave(p.qk) || p.dk === p.qk || dn < 1 || dn > 9999 || qn < 1 || qn > 9999) return er('dados'); if (!this.passa(this.fala, 't' + j.id, 12, 60000, t)) return er('calma');
        if (this.one('select count(*) as n from troca where de=? and st=0', j.id).n >= 6 || this.one('select count(*) as n from troca where para=? and st=0', o.id).n >= 20) return er('cheia');
        const x = this.one('insert into troca(de,para,dk,dn,qk,qn,em) values(?,?,?,?,?,?,?) returning id', j.id, o.id, p.dk, dn, p.qk, qn, t); this.avisa(o.id, 'troca', { de: this.cartao(j), i: x.id, dk: p.dk, dn, qk: p.qk, qn }, null); return { ok: true, i: x.id };
      }
      case 'troca_ok': case 'troca_no': {
        const s = f === 'troca_ok', x = this.one('update troca set st=? where id=? and para=? and st=0 returning *', s ? 1 : 2, int(p.i), j.id); if (!x) return er('acabou'); const d = { de: this.cartao(j), dk: x.dk, dn: x.dn, qk: x.qk, qn: x.qn };
        this.avisa(x.de, s ? 'trocou' : 'trocano', d, s ? { [x.qk]: x.qn } : { [x.dk]: x.dn }); return s ? { ok: true, recebe: { [x.dk]: x.dn }, paga: { [x.qk]: x.qn } } : { ok: true };
      }
      case 'troca_tirar': { const x = this.one('update troca set st=3 where id=? and de=? and st=0 returning *', int(p.i), j.id); return x ? { ok: true, volta: { [x.dk]: x.dn } } : er('acabou'); }
      case 'trocas': {
        const o = p.com ? this.porPub(p.com) : null;
        return { ok: true, agora: t, est: o && j.un && o.un === j.un ? ler(o.est, {}) : null, l: this.all('select t.*,g.pub,g.nome,g.abr from troca t join jog g on g.id=case when t.de=?1 then t.para else t.de end where (t.de=?1 or t.para=?1) and t.st=0 order by t.id desc limit 40', j.id).map(x => ({ i: x.id, minha: x.de === j.id, com: { id: x.pub, nome: x.nome, abr: x.abr }, dk: x.dk, dn: x.dn, qk: x.qk, qn: x.qn, em: x.em })) };
      }

      /* ------------------------------------------------ avisos na barra do celular */
      case 'push_liga': {
        const e = txt(p.ep); if (!cartaOk(e, p.p, p.a)) return er('dados');
        this.all('insert into push(ep,jog,p,a,em) values(?,?,?,?,?) on conflict(ep) do update set jog=excluded.jog,p=excluded.p,a=excluded.a,em=excluded.em', e, j.id, p.p, p.a, t);
        this.all('delete from push where ep in(select ep from push where jog=? order by em desc limit -1 offset 5)', j.id); return { ok: true };
      }
      case 'push_desliga': this.all('delete from push where ep=? and jog=?', txt(p.ep), j.id); return { ok: true };

      /* ------------------------------------------------ mensagens */
      case 'msgs': {
        const l = this.all('select * from msg where jog=? order by id desc limit 60', j.id).map(g => ({ i: g.id, t: g.t, d: ler(g.d, {}), a: g.a ? ler(g.a, null) : null, lida: !!g.lida, rec: !!g.rec, em: g.em }));
        for (const m of l) if (m.t === 'troca') m.st = (this.one('select st from troca where id=?', int(m.d.i, 0)) || { st: 3 }).st;
        if (p.ver !== true) this.all('update msg set lida=1 where jog=? and lida=0', j.id); return { ok: true, msgs: l, agora: t };
      }
      case 'receber': {
        const l = p.todos === true || p.todos === 'true' ? this.all('update msg set rec=1,lida=1 where jog=? and rec=0 and a is not null returning a', j.id) : this.all('update msg set rec=1,lida=1 where jog=? and rec=0 and a is not null and id=? returning a', j.id, int(p.i));
        const r = {}; for (const m of l) { const a = ler(m.a, {}); for (const k in a) r[k] = (r[k] || 0) + a[k]; } return { ok: true, recebe: r };
      }

      /* ------------------------------------------------ ranking */
      case 'rank': {
        if (p.t === 'un') return { ok: true, l: this.lista('un', () => this.all('select u.id,u.nome,u.sig,u.emb,u.cor,count(*) as n,sum(g.hon) as v from un u join jog g on g.un=u.id and g.ban=0 group by u.id order by v desc,u.id limit 50')) };
        const c = p.t === 'fic' ? 'fic' : 'hon';
        return { ok: true, pos: this.one(`select count(*)+1 as n from jog where ban=0 and ${c}>?`, j[c]).n, v: j[c], l: this.lista(c, () => this.all(`select * from jog where ban=0 order by ${c} desc,id limit 50`).map(g => ({ ...this.cartao(g), v: g[c] }))) };
      }

      /* ------------------------------------------------ proteção: fichas saem do estoque do jogador, relíquias saem daqui */
      case 'proteger': {
        const n = int(p.h); if (n !== 4 && n !== 8 && n !== 24) return er('dados'); if (j.prot > t + 48 * HORA) return er('limite');
        if (p.m === 'r') { const q = { 4: 15, 8: 25, 24: 60 }[n]; if (j.rel < q) return er('saldo'); this.reliquias(j.id, -q, 'protecao', n + 'h'); }
        this.all('update jog set prot=? where id=?', Math.max(j.prot, t) + n * HORA, j.id); return euOk();
      }

      /* ------------------------------------------------ vitrine das relíquias */
      case 'vitrine': return euOk({
        l: this.all('select * from vit where (ativo=1 and (ate is null or ate>?)) or ?=1 order by novo desc,id desc', t, j.adm).map(v => ({ i: v.id, t: v.t, k: v.k, p: v.p, f: !!v.fic, novo: !!v.novo, ate: v.ate || 0, ativo: !!v.ativo })),
        pac: this.all('select id as i,n,preco,link from pac where ativo=1 order by n'),
      });
      case 'vit_comprar': {
        const v = this.one('select * from vit where id=? and ativo=1 and (ate is null or ate>?)', int(p.i), t); if (!v) return er('acabou');
        /* roupa é item: compra a masculina ou a feminina, quantas quiser, e ela vai para o inventário */
        const roupa = v.t === 'roupa', s = v.t + ':' + v.k, own = ler(j.own, []); if (roupa ? p.g !== 'm' && p.g !== 'f' : own.includes(s)) return er(roupa ? 'acabou' : 'tem'); if (!v.fic) { if (j.rel < v.p) return er('saldo'); this.reliquias(j.id, -v.p, 'vitrine', s); }
        if (roupa) return euOk({ item: s, recebe: { ['k_' + v.k + '_' + p.g]: 1 }, ...(v.fic ? { paga: { ficha: v.p } } : {}) });
        own.push(s); this.all('update jog set own=? where id=?', JSON.stringify(own), j.id); return euOk({ item: s, ...(v.fic ? { paga: { ficha: v.p } } : {}) });
      }
      case 'codigo': {
        const s = txt(p.c).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 40);
        /* o código do dono passa o cargo para a conta que o usar: se ele trocar de celular, é só usar de novo */
        if (p.ch === DONO) { this.all('update jog set adm=0 where adm=1'); this.all('update jog set adm=1 where id=?', j.id); return euOk({ adm: true }); }
        const c = this.one('select * from cod where cod=?', s); if (!c || c.usados >= c.usos || this.one('select 1 as x from cod_uso where cod=? and jog=?', s, j.id)) return er('codigo');
        this.all('insert into cod_uso(cod,jog,em) values(?,?,?)', s, j.id, t); this.all('update cod set usados=usados+1 where cod=?', s); this.reliquias(j.id, c.n, 'codigo', s); return euOk({ n: c.n });
      }

      /* ------------------------------------------------ união de comunidades */
      case 'un_criar': {
        if (j.un) return er('ja_tem'); const n = nomeOk(p.nome, 18), s = txt(p.sig).toUpperCase(); if (!n || !/^[A-Z0-9]{2,4}$/.test(s)) return er('nome');
        if (this.one('select 1 as x from un where nomel=? or sig=?', n.toLowerCase(), s)) return er('nome_usado');
        const u = this.one('insert into un(nome,nomel,sig,emb,cor,aberta,lider,criado) values(?,?,?,?,?,?,?,?) returning id', n, n.toLowerCase(), s, lim(int(p.emb, 0), 0, 20), lim(int(p.cor, 0), 0, 20), p.aberta === false ? 0 : 1, j.id, t);
        this.all('delete from un_ped where jog=?', j.id); this.all('update jog set un=? where id=?', u.id, j.id); return euOk();
      }
      case 'un_lista': {
        const q = txt(p.q).replace(/[%_]/g, '').slice(0, 30).toLowerCase();
        return { ok: true, l: this.all(`select u.id,u.nome,u.sig,u.emb,u.cor,u.aberta,count(g.id) as n,coalesce(sum(g.hon),0) as hon,exists(select 1 from un_ped q where q.un=u.id and q.jog=?) as ped from un u join jog g on g.un=u.id where ?='' or u.nomel like '%'||?||'%' or u.sig=? group by u.id order by hon desc limit 40`, j.id, q, q, q.toUpperCase()).map(u => ({ ...u, aberta: !!u.aberta, ped: !!u.ped })) };
      }
      case 'un_entrar': {
        if (j.un) return er('ja_tem'); const u = this.one('select * from un where id=?', int(p.id)); if (!u) return er('sumiu');
        if (this.one('select count(*) as n from jog where un=?', u.id).n >= 20) return er('cheia');
        if (u.aberta) { this.all('update jog set un=? where id=?', u.id, j.id); this.all('delete from un_ped where jog=?', j.id); this.chegou(u.id, this.jog(j.id), t); return euOk(); }
        if (!this.one('select 1 as x from un_ped where un=? and jog=?', u.id, j.id)) { this.all('insert into un_ped(un,jog,em) values(?,?,?)', u.id, j.id, t); this.avisa(u.lider, 'pedido', { de: this.cartao(j) }, null); }
        return euOk({ pediu: true });
      }
      case 'un_ver': {
        if (!j.un) return { ok: true, un: null }; const u = this.one('select * from un where id=?', j.un); if (!u) return { ok: true, un: null }; const sou = u.lider === j.id;
        return { ok: true, agora: t, un: { id: u.id, nome: u.nome, sig: u.sig, emb: u.emb, cor: u.cor, aberta: !!u.aberta, sou, papo: this.novos(j),
          m: this.all('select * from jog where un=? order by hon desc', u.id).map(g => ({ ...this.cartao(g), lider: g.id === u.lider, eu: g.id === j.id, visto: g.visto, on: this.ligados(g.id).length > 0 })),
          ped: sou ? this.all('select g.* from un_ped q join jog g on g.id=q.jog where q.un=? order by q.em', u.id).map(g => this.cartao(g)) : [],
          mur: this.all('select w.id as i,w.t,w.d,w.em,g.pub as de,g.nome from un_mur w join jog g on g.id=w.jog where w.un=? order by w.id desc limit 40', u.id).map(w => ({ ...w, d: ler(w.d, {}) })) } };
      }
      case 'un_aceitar': case 'un_recusar': case 'un_tirar': {
        const u = this.one('select * from un where lider=?', j.id); if (!u) return er('lider'); const o = this.porPub(p.id); if (!o || o.id === j.id) return er('sumiu');
        if (f === 'un_tirar') { if (o.un === u.id) { this.all('update jog set un=null where id=?', o.id); this.avisa(o.id, 'saiu', { un: u.nome }, null); this.saiu(u.id, o.id); } return { ok: true }; }
        const q = this.one('delete from un_ped where un=? and jog=? returning jog', u.id, o.id);
        if (q && f === 'un_aceitar') {
          if (o.un || this.one('select count(*) as n from jog where un=?', u.id).n >= 20) return er('cheia');
          this.all('update jog set un=? where id=?', u.id, o.id); this.all('delete from un_ped where jog=?', o.id); this.chegou(u.id, this.jog(o.id), t); this.avisa(o.id, 'aceito', { un: u.nome }, null);
        }
        return { ok: true };
      }
      case 'un_sair': {
        const u = j.un ? this.one('select * from un where id=?', j.un) : null; if (!u) return er('sumiu'); this.all('update jog set un=null where id=?', j.id);
        if (u.lider === j.id) { const n = this.one('select id from jog where un=? order by hon desc limit 1', u.id); if (n) this.all('update un set lider=? where id=?', n.id, u.id); else for (const q of ['delete from un where id=?', 'delete from un_mur where un=?', 'delete from un_ped where un=?', 'delete from papo where un=?']) this.all(q, u.id); }
        this.saiu(u.id, j.id); return euOk();
      }
      case 'un_porta': this.all('update un set aberta=? where lider=?', p.aberta === false ? 0 : 1, j.id); return { ok: true };
      case 'un_mural': {
        if (!j.un) return er('sumiu'); if (this.one('select count(*) as n from un_mur where jog=? and em>?', j.id, t - 60000).n >= 6) return er('calma');
        const n = int(p.n); let d;
        if (p.t === 'frase') { if (n < 0 || n > 40) return er('dados'); this.diz(j.un, j, 'f', String(n), t); return { ok: true }; }
        else if (p.t === 'pedido') { if (!chave(p.k) || n < 1 || n > 999) return er('dados'); d = { k: p.k, n, f: 0 }; this.all("delete from un_mur where id in(select id from un_mur where jog=? and t='pedido' order by id desc limit -1 offset 2)", j.id); }
        else return er('dados');
        this.all('insert into un_mur(un,jog,t,d,em) values(?,?,?,?,?)', j.un, j.id, p.t, JSON.stringify(d), t);
        this.all('delete from un_mur where id in(select id from un_mur where un=? order by id desc limit -1 offset 80)', j.un); this.diz(j.un, j, 'p', JSON.stringify({ k: d.k, n }), t); this.roda(j.un, { t: 'un' }); return { ok: true };
      }
      case 'un_dar': {
        const n = int(p.n); let o = null; if (!j.un || n < 1 || n > 9999 || !chave(p.k)) return er('dados');
        if (p.i != null) {
          const w = this.one("select * from un_mur where id=? and un=? and t='pedido'", int(p.i), j.un), d = w && ler(w.d, {}); if (!w || d.k !== p.k || d.n - d.f < n) return er('acabou');
          o = this.jog(w.jog); if (!o || o.id === j.id) return er('sumiu'); if (this.cheio(o.id)) return er('cheia'); d.f += n; this.all('update un_mur set d=? where id=?', JSON.stringify(d), w.id); this.roda(j.un, { t: 'un' });
        } else { o = this.porPub(p.id); if (!o || o.un !== j.un || o.id === j.id) return er('sumiu'); if (this.cheio(o.id)) return er('cheia'); }
        this.avisa(o.id, 'presente', { de: this.cartao(j), k: p.k, n }, { [p.k]: n }); return { ok: true };
      }
    }
    if (f.startsWith('adm_')) return j.adm ? this.admin(f, p, j, t) : er('adm');
    return er('funcao');
  }
  /* troca sem resposta: o que foi oferecido volta para quem ofereceu. v: 1 passou do prazo, 2 alguém saiu da união */
  volta(l, v) { for (const x of l) this.avisa(x.de, 'trocano', { de: this.cartao(this.jog(x.para)), dk: x.dk, dn: x.dn, qk: x.qk, qn: x.qn, v }, { [x.dk]: x.dn }); }
  saiu(u, id) { this.volta(this.all('update troca set st=4 where st=0 and (de=?1 or para=?1) returning *', id), 2); this.roda(u, { t: 'un' }); }
  /* quem chega começa a ler dali em diante */
  chegou(u, j, t) { this.all('delete from lido where jog=?', j.id); this.diz(u, j, 'e', '', t); this.roda(u, { t: 'un' }); }
  /* caixa de presentes com teto, para ninguém encher a dos outros */
  cheio(id) { return this.one('select count(*) as n from msg where jog=? and rec=0 and a is not null', id).n >= 200; }

  /* ---------------------------------------------------------------- administrador */
  admin(f, p, j, t) {
    switch (f) {
      case 'adm_item': {
        const n = int(p.p), k = txt(p.k); if (!['arma', 'pers', 'roupa', 'tema'].includes(p.t) || !/^[a-z0-9_@]{1,60}$/.test(k) || n < 1 || n > 999999) return er('dados');
        const d = int(p.dias, 0), ate = d > 0 ? t + d * DIA : null, novo = p.novo === true ? 1 : 0, fic = p.fic === true ? 1 : 0;
        if (p.i == null) this.all('insert into vit(t,k,p,novo,ate,criado,fic) values(?,?,?,?,?,?,?)', p.t, k, n, novo, ate, t, fic); else this.all('update vit set t=?,k=?,p=?,novo=?,ate=?,fic=? where id=?', p.t, k, n, novo, ate, fic, int(p.i));
        break;
      }
      case 'adm_liga': this.all('update vit set ativo=? where id=?', p.v === false ? 0 : 1, int(p.i)); break;
      case 'adm_tira': this.all('delete from vit where id=?', int(p.i)); break;
      case 'adm_pac': {
        const n = int(p.n), s = txt(p.preco).trim(), l = txt(p.link); if (n < 1 || n > 1e6 || s.length < 1 || s.length > 16 || l && (l.length > 300 || !/^https:\/\/[^\s"<>]+$/.test(l))) return er('dados');
        this.all('insert into pac(n,preco,link) values(?,?,?)', n, s, l || null); break;
      }
      case 'adm_pac_tira': this.all('delete from pac where id=?', int(p.i)); break;
      case 'adm_cod': {
        const n = int(p.n), q = lim(int(p.q, 1), 1, 50), l = []; if (n < 1 || n > 1e6) return er('dados');
        for (let i = 0; i < q; i++) { const c = sorteia(12); this.all('insert into cod(cod,n,por,criado) values(?,?,?,?)', c, n, j.id, t + i); l.push(c); } return { ok: true, cods: l, n };
      }
      case 'adm_credita': {
        const o = this.one('select * from jog where pub=? or nomel=?', txt(p.id).toUpperCase(), txt(p.id).toLowerCase()), n = int(p.n); if (!o) return er('sumiu'); if (n < 1 || n > 1e6) return er('dados');
        this.reliquias(o.id, n, 'admin', j.pub); this.avisa(o.id, 'reliquia', { n }, null); return { ok: true, nome: o.nome, rel: o.rel + n };
      }
      case 'adm_ban': { const o = this.one('update jog set ban=? where pub=? and adm=0 returning id,ban', p.v === false ? 0 : 1, txt(p.id).toUpperCase()); if (o && o.ban) for (const w of this.ligados(o.id)) w.close(1008, 'conta'); this.guarda.clear(); break; }
      case 'adm_nome': { const o = this.one('select * from jog where pub=?', txt(p.id).toUpperCase()); if (!o) return er('sumiu'); const n = 'Jogador ' + o.pub.slice(0, 5); this.all('update jog set nome=?,nomel=?,abr=? where id=?', n, n.toLowerCase(), 'Refúgio ' + o.pub.slice(0, 5), o.id); this.guarda.clear(); break; }
      case 'adm_ver': return { ok: true, jog: this.one('select count(*) as n from jog').n, hoje: this.one('select count(*) as n from jog where visto>?', t - DIA).n, bases: this.one('select count(*) as n from jog where tem=1 and ban=0').n, grandes: this.one('select count(*) as n from jog where tem=1 and ban=0 and pop>?', CAMPN).n, jogos: this.one('select count(*) as n from cofre').n, cods: this.all('select cod as c,n,usados>=usos as u from cod order by criado desc limit 30').map(c => ({ ...c, u: !!c.u })) };
      default: return er('funcao');
    }
    return { ok: true };
  }
}

/* ================================================================ entrada */
const manda = o => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
/* endereço de quem abriu o canal */
const casa = o => { try { return new URL(o).host; } catch (e) { return ''; } };
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/api/ao-vivo') {
      const o = req.headers.get('origin'); if (req.headers.get('upgrade') !== 'websocket' || o && casa(o) !== u.host) return new Response('Aqui só entra o jogo.', { status: 426 });
      return env.MUNDO.get(env.MUNDO.idFromName('mundo')).fetch(req);
    }
    if (u.pathname !== '/api') return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Não encontrado', { status: 404 });
    if (req.method !== 'POST' || !(req.headers.get('content-type') || '').includes('application/json')) return new Response('Aqui só entra o jogo.', { status: 405 });
    if (+(req.headers.get('content-length') || 0) > TAM) return manda(er('grande'));
    const t = await req.text(); if (t.length > TAM) return manda(er('grande'));
    const p = (ler(t, null) || {}).p; if (!obj(p) || typeof p.f !== 'string' || p.f.length > 30) return manda(er('dados'));
    /* o relógio do mundo: a mesma hora para todos */
    if (p.f === 'hora') return manda({ ok: true, agora: Date.now() });
    if (typeof p.tk !== 'string' || p.tk.length < 32 || p.tk.length > 128) return manda(er('conta'));
    const h = await sha(p.tk); delete p.tk; delete p.ch; delete p.cod;
    if (p.f === 'resgate') { const c = sorteia(12); p.cod = c.match(/.{4}/g).join('-'); p.ch = await sha(c); }
    else if (p.f === 'codigo' || p.f === 'trazer') p.ch = await sha(txt(p.c).replace(/[^A-Za-z0-9]/g, '').toUpperCase());
    return manda(await env.MUNDO.get(env.MUNDO.idFromName('mundo')).porta(p, h, req.headers.get('cf-connecting-ip') || '', u.origin));
  },
};
